/**
 * The office: foreman's home page, a 3D view of its live state built with Three.js (pinned
 * version, loaded from jsDelivr). One zone per project or repository, with as many desks as people
 * in it; every agent or routine run in progress is its own person, sitting and typing, and is gone
 * as soon as it ends (finished runs are only in the Runs panel; dry runs are never people). Desks
 * stay empty when nobody works. Tasks are post-its on a whiteboard, routines are on a wall
 * calendar under a clock, reports are a filing cabinet, the run history a server rack and the
 * memory a bookshelf. Clicking an object opens its panel (built by app.js) beside the scene; the HUD
 * lists who is working and reaches every panel. The API is polled every few seconds and the scene
 * is updated in place. All text reaches the page as canvas drawings or textContent, never as HTML.
 * The pure decisions (who is drawn, numbering, desks, layout, labels, framing) are in logic.js.
 */
import {
  BOARD_TOP, CEO_DESK_X, CEO_SLOT_Z, MAX_CEOS, ROOM_MIN_D, ROOM_MIN_W, SUITE_D, SUITE_W, ZONES_START_Z, assignSeats, appearanceOf,
  bubbleLift, ceoAgentSet, ceoHudLine, ceoLook, ceoPlacement, fitFontSize, fitPill, formatElapsed, frameBox, hashOf,
  initialView, layoutLabels, layoutZones, parseTime, planZones, presentChildren, roomSize, selectCeos, selectPeople,
  viewInsets, wallLayout, wholeBox, windowZs, zoneNameOf,
} from './logic.js';

const THREE_URL = 'https://cdn.jsdelivr.net/npm/three@0.160.0/+esm';
const ORBIT_URL = 'https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/controls/OrbitControls.js/+esm';

const POLL_MS = 5000;
const WALL_H = 8;
const BACK_Z = 0;
const MAX_ZONES = 12;
const MAX_DESKS = 8;
const ZONE_W = 10;
const ZONE_HEAD = 1.4;
const ZONE_ROW_D = 3.6;
const ZONE_SIGN = { w: ZONE_W - 1.8, h: 1.2, y: 1.1 };
const HUD_KEY = 'foreman.office.hud';
const BOARD = { x: 2, y: BOARD_TOP - 2.15, w: 18.8, h: 4.3 }; // placeWall sets the real size (wallLayout)
const CALENDAR = { x: -17, y: 2.5, w: 9, h: 3.6 };
const POSTIT = 0.9;
const COLUMNS = [['open', 'Open'], ['in_progress', 'In progress'], ['done', 'Done']];
const PRIORITY_COLORS = { high: '#ff9eb5', medium: '#ffe680', low: '#c3f0b4' };
const PRIORITY_RANK = { high: 0, medium: 1, low: 2 };
/** Indicator colours by run status. */
const STATUS_COLORS = { running: '#3b82f6', ok: '#22c55e', issues: '#f59e0b', error: '#ef4444', skipped: '#9ca3af' };
const STATUS_TEXT = { running: 'working', ok: 'done', issues: 'issues', error: 'error', skipped: 'skipped' };
const CARPETS = ['#7f9cc0', '#8fb59a', '#c79a8a', '#b5a1c9', '#c9b27f', '#7fb5b8', '#b88fa3', '#9aa5b5'];
const CODE_COLORS = ['#7dd3fc', '#86efac', '#fda4af', '#fde68a', '#c4b5fd'];

function truncate(text, max) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Seeded random numbers, so generated textures look the same on every load. */
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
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
  const room = { w: ROOM_MIN_W, d: ROOM_MIN_D };

  // ---- Renderer, camera, controls -------------------------------------------------------
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.95;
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
  const hudWorking = el('div', { class: 'working' });
  const hudCeos = el('div', { class: 'working ceos', hidden: true });
  const views = el('div', { class: 'views' },
    el('button', { type: 'button', text: 'Busy zones', onclick: () => frameCamera('busy') }),
    el('button', { type: 'button', text: 'Whole office', onclick: () => frameCamera('all') }));
  const hudBody = el('div', { class: 'hud-body' }, hudStatus, hudCeos, el('h2', { text: 'Working now' }), hudWorking, views, ui.menu());
  const hudToggle = el('button', { type: 'button', class: 'hud-toggle', 'aria-controls': 'hud-body' });
  hudBody.id = 'hud-body';
  const setHudCollapsed = (collapsed, save = true) => {
    hud.classList.toggle('collapsed', collapsed);
    hudBody.hidden = collapsed;
    hudToggle.textContent = collapsed ? 'Show' : 'Hide';
    hudToggle.setAttribute('aria-expanded', String(!collapsed));
    if (save) {
      try {
        localStorage.setItem(HUD_KEY, collapsed ? '1' : '0');
      } catch {
        // storage unavailable: the state just is not remembered
      }
    }
    measureBlockers();
  };
  hudToggle.onclick = () => setHudCollapsed(!hud.classList.contains('collapsed'));
  hud.append(el('div', { class: 'hud-head' }, el('h1', { text: 'foreman · office' }), hudToggle), hudBody);
  const tip = el('div', { class: 'office-tip', hidden: true, 'aria-hidden': 'true' });
  const panel = el('aside', { class: 'panel-side', hidden: true, 'aria-labelledby': 'panel-title' });
  root.replaceChildren(renderer.domElement, hud, tip, panel);
  ui.setHost({
    closable: true,
    show: (...content) => {
      panel.replaceChildren(...content);
      panel.hidden = false;
      panel.scrollTop = 0;
      measureBlockers();
    },
    close: () => { panel.hidden = true; measureBlockers(); },
  });

  /** Screen rectangles (relative to the canvas) that cover the scene: no 3D label is drawn under them. */
  let blockers = [];
  function measureBlockers() {
    const base = renderer.domElement.getBoundingClientRect();
    blockers = [hud, panel].filter((node) => !node.hidden).map((node) => {
      const r = node.getBoundingClientRect();
      return { x0: r.left - base.left - 6, y0: r.top - base.top - 6, x1: r.right - base.left + 6, y1: r.bottom - base.top + 6 };
    });
  }
  let hudSaved = null;
  try {
    hudSaved = localStorage.getItem(HUD_KEY);
  } catch {
    // storage unavailable: start expanded
  }
  setHudCollapsed(hudSaved === '1', false);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#1b2230');
  const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 400);
  camera.position.set(0, 24, 30);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(0, 0, 8);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.minDistance = 4;
  controls.maxDistance = 120;
  controls.maxPolarAngle = Math.PI * 0.47;
  controls.screenSpacePanning = false;
  controls.addEventListener('change', () => {
    const t = controls.target;
    t.x = Math.max(-room.w / 2, Math.min(room.w / 2, t.x));
    t.z = Math.max(0, Math.min(room.d, t.z));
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
  /** Free a material that owns its texture (labels, post-its). */
  const freeMaterial = (material) => {
    material.map?.dispose();
    material.dispose();
    disposables.delete(material);
  };
  const std = (color, extra = {}) => keep(new THREE.MeshStandardMaterial({ color, roughness: 0.8, ...extra }));
  const mesh = (geometry, material, { shadow = true, receive = true } = {}) => {
    const m = new THREE.Mesh(geometry, material);
    m.castShadow = shadow;
    m.receiveShadow = receive;
    return m;
  };
  /** Decoration that clicks pass through. */
  const decor = (m) => {
    m.raycast = () => {};
    return m;
  };

  /** A canvas texture; draw on `ctx`, then set `texture.needsUpdate = true`. */
  function canvasTexture(width, height, { repeat = false } = {}) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = 4;
    if (repeat) texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
    return { canvas, ctx: canvas.getContext('2d'), texture };
  }

  // ---- Generated textures ---------------------------------------------------------------------
  /** Narrow, long planks in a muted neutral wood; the texture covers 4 m, so a plank is ~0.17 m wide. */
  function woodFloorTexture() {
    const size = 1024;
    const c = canvasTexture(size, size, { repeat: true });
    const r = rng(7);
    const { ctx } = c;
    ctx.fillStyle = '#3a3128';
    ctx.fillRect(0, 0, size, size);
    const rows = 24;
    const h = size / rows;
    for (let row = 0; row < rows; row += 1) {
      let x = -r() * 300;
      while (x < size) {
        const w = 256 + r() * 300;
        ctx.fillStyle = `hsl(${28 + r() * 8} ${13 + r() * 8}% ${36 + r() * 9}%)`;
        ctx.fillRect(x, row * h + 1, w - 2, h - 2);
        for (let k = 0; k < 4; k += 1) {
          const y = row * h + 4 + r() * (h - 8);
          ctx.strokeStyle = `rgba(45,32,20,${0.05 + r() * 0.07})`;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(x, y);
          ctx.bezierCurveTo(x + w * 0.3, y + r() * 3 - 1.5, x + w * 0.6, y + r() * 3 - 1.5, x + w, y);
          ctx.stroke();
        }
        x += w;
      }
    }
    c.texture.needsUpdate = true;
    return c.texture;
  }

  function paintTexture() {
    const c = canvasTexture(256, 256, { repeat: true });
    const r = rng(11);
    c.ctx.fillStyle = '#ece5d6';
    c.ctx.fillRect(0, 0, 256, 256);
    for (let i = 0; i < 1800; i += 1) {
      c.ctx.fillStyle = `rgba(${r() > 0.5 ? '255,255,255' : '120,100,70'},0.05)`;
      c.ctx.fillRect(r() * 256, r() * 256, 2, 2);
    }
    c.texture.needsUpdate = true;
    return c.texture;
  }

  function carpetTexture() {
    const c = canvasTexture(128, 128, { repeat: true });
    const r = rng(23);
    c.ctx.fillStyle = '#e8e8e8';
    c.ctx.fillRect(0, 0, 128, 128);
    for (let i = 0; i < 2600; i += 1) {
      const v = 200 + Math.floor(r() * 55);
      c.ctx.fillStyle = `rgb(${v},${v},${v})`;
      c.ctx.fillRect(r() * 128, r() * 128, 2, 2);
    }
    c.texture.needsUpdate = true;
    return c.texture;
  }

  function deskWoodTexture() {
    const c = canvasTexture(256, 256, { repeat: true });
    const r = rng(31);
    c.ctx.fillStyle = '#d2a979';
    c.ctx.fillRect(0, 0, 256, 256);
    for (let i = 0; i < 40; i += 1) {
      c.ctx.strokeStyle = `rgba(110,70,30,${0.07 + r() * 0.1})`;
      c.ctx.lineWidth = 1 + r() * 1.5;
      const y = r() * 256;
      c.ctx.beginPath();
      c.ctx.moveTo(0, y);
      c.ctx.bezierCurveTo(80, y + r() * 8 - 4, 170, y + r() * 8 - 4, 256, y);
      c.ctx.stroke();
    }
    c.texture.needsUpdate = true;
    return c.texture;
  }

  function skyTexture() {
    const c = canvasTexture(256, 384);
    const { ctx } = c;
    const g = ctx.createLinearGradient(0, 0, 0, 384);
    g.addColorStop(0, '#5ea6f5');
    g.addColorStop(0.7, '#cfe8ff');
    g.addColorStop(1, '#eaf6ff');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 256, 384);
    const r = rng(5);
    for (let i = 0; i < 7; i += 1) {
      const x = r() * 256;
      const y = 40 + r() * 190;
      for (let k = 0; k < 5; k += 1) {
        ctx.fillStyle = 'rgba(255,255,255,0.55)';
        ctx.beginPath();
        ctx.ellipse(x + k * 16 - 32, y + r() * 8, 26 + r() * 14, 10 + r() * 6, 0, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.fillStyle = '#9ccf9a';
    ctx.beginPath();
    ctx.moveTo(0, 340);
    ctx.quadraticCurveTo(70, 300, 140, 335);
    ctx.quadraticCurveTo(200, 360, 256, 320);
    ctx.lineTo(256, 384);
    ctx.lineTo(0, 384);
    ctx.fill();
    c.texture.needsUpdate = true;
    return c.texture;
  }

  function beamTexture() {
    const c = canvasTexture(256, 64);
    const { ctx } = c;
    const g = ctx.createLinearGradient(0, 0, 256, 0);
    g.addColorStop(0, 'rgba(255,236,190,0.9)');
    g.addColorStop(1, 'rgba(255,236,190,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 256, 64);
    ctx.globalCompositeOperation = 'destination-in';
    const v = ctx.createLinearGradient(0, 0, 0, 64);
    v.addColorStop(0, 'rgba(0,0,0,0)');
    v.addColorStop(0.3, 'rgba(0,0,0,1)');
    v.addColorStop(0.7, 'rgba(0,0,0,1)');
    v.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = v;
    ctx.fillRect(0, 0, 256, 64);
    c.texture.needsUpdate = true;
    return c.texture;
  }

  function glowTexture() {
    const c = canvasTexture(128, 128);
    const g = c.ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
    g.addColorStop(0, 'rgba(255,214,150,0.9)');
    g.addColorStop(1, 'rgba(255,214,150,0)');
    c.ctx.fillStyle = g;
    c.ctx.fillRect(0, 0, 128, 128);
    c.texture.needsUpdate = true;
    return c.texture;
  }

  /** Lines of "code" that tile vertically; scrolled on the screens of whoever is working. */
  function codeTexture(seed) {
    const c = canvasTexture(256, 512, { repeat: true });
    const r = rng(seed);
    const { ctx } = c;
    ctx.fillStyle = '#0b1626';
    ctx.fillRect(0, 0, 256, 512);
    for (let y = 12; y < 512; y += 18) {
      let x = 12 + Math.floor(r() * 3) * 22;
      while (x < 230) {
        const w = 18 + r() * 60;
        ctx.fillStyle = CODE_COLORS[Math.floor(r() * CODE_COLORS.length)];
        ctx.globalAlpha = 0.85;
        ctx.fillRect(x, y, w, 8);
        x += w + 8;
        if (r() < 0.22) break;
      }
    }
    ctx.globalAlpha = 1;
    c.texture.repeat.set(1, 0.3);
    c.texture.needsUpdate = true;
    return c.texture;
  }

  // ---- Geometries and materials -------------------------------------------------------------
  function roundedSlab(w, d, h, r, bevel) {
    const shape = new THREE.Shape();
    const x = -w / 2;
    const y = -d / 2;
    shape.moveTo(x + r, y);
    shape.lineTo(x + w - r, y);
    shape.quadraticCurveTo(x + w, y, x + w, y + r);
    shape.lineTo(x + w, y + d - r);
    shape.quadraticCurveTo(x + w, y + d, x + w - r, y + d);
    shape.lineTo(x + r, y + d);
    shape.quadraticCurveTo(x, y + d, x, y + d - r);
    shape.lineTo(x, y + r);
    shape.quadraticCurveTo(x, y, x + r, y);
    const g = new THREE.ExtrudeGeometry(shape, { depth: h, bevelEnabled: true, bevelThickness: bevel, bevelSize: bevel, bevelSegments: 2, curveSegments: 6 });
    g.rotateX(-Math.PI / 2);
    g.translate(0, bevel, 0);
    return g;
  }
  const unitBox = keep(new THREE.BoxGeometry(1, 1, 1));
  const geo = {
    unitBox,
    plane: keep(new THREE.PlaneGeometry(1, 1)),
    deskTop: keep(roundedSlab(1.8, 0.9, 0.04, 0.12, 0.012)),
    deskLeg: keep(new THREE.CylinderGeometry(0.022, 0.022, 0.74, 8)),
    bezel: keep(new THREE.BoxGeometry(1, 0.62, 0.05)),
    screen: keep(new THREE.PlaneGeometry(0.92, 0.54)),
    neck: keep(new THREE.BoxGeometry(0.06, 0.26, 0.04)),
    standBase: keep(new THREE.CylinderGeometry(0.2, 0.22, 0.02, 20)),
    keyboard: keep(new THREE.BoxGeometry(0.44, 0.02, 0.15)),
    mouse: keep(new THREE.CapsuleGeometry(0.025, 0.04, 3, 8)),
    mug: keep(new THREE.CylinderGeometry(0.04, 0.035, 0.09, 12)),
    mugHandle: keep(new THREE.TorusGeometry(0.025, 0.007, 6, 10)),
    seat: keep(new THREE.CylinderGeometry(0.27, 0.25, 0.07, 18)),
    chairBack: keep(roundedSlab(0.5, 0.06, 0.46, 0.08, 0.02)),
    chairPost: keep(new THREE.CylinderGeometry(0.03, 0.03, 0.3, 8)),
    chairBase: keep(new THREE.CylinderGeometry(0.25, 0.25, 0.04, 5)),
    torso: keep(new THREE.CapsuleGeometry(0.23, 0.36, 4, 12)),
    vest: keep(new THREE.CapsuleGeometry(0.245, 0.2, 4, 12)),
    neckP: keep(new THREE.CylinderGeometry(0.07, 0.08, 0.12, 10)),
    head: keep(new THREE.SphereGeometry(0.2, 22, 16)),
    hairCap: keep(new THREE.SphereGeometry(0.212, 22, 12, 0, Math.PI * 2, 0, Math.PI * 0.54)),
    hairLong: keep(new THREE.BoxGeometry(0.4, 0.44, 0.13)),
    hairBun: keep(new THREE.SphereGeometry(0.09, 10, 8)),
    hairCurl: keep(new THREE.SphereGeometry(0.235, 14, 10)),
    eye: keep(new THREE.SphereGeometry(0.026, 8, 6)),
    glass: keep(new THREE.TorusGeometry(0.045, 0.008, 6, 16)),
    band: keep(new THREE.TorusGeometry(0.205, 0.022, 8, 24)),
    upperArm: keep(new THREE.CapsuleGeometry(0.06, 0.2, 3, 8)),
    foreArm: keep(new THREE.CapsuleGeometry(0.052, 0.19, 3, 8)),
    hand: keep(new THREE.SphereGeometry(0.058, 10, 8)),
    upperLeg: keep(new THREE.CapsuleGeometry(0.1, 0.32, 3, 8)),
    lowerLeg: keep(new THREE.CapsuleGeometry(0.083, 0.24, 3, 8)),
    shoe: keep(new THREE.BoxGeometry(0.15, 0.08, 0.28)),
    jacket: keep(new THREE.CapsuleGeometry(0.248, 0.4, 4, 12)),
    tie: keep(new THREE.BoxGeometry(0.075, 0.34, 0.02)),
    halo: keep(new THREE.RingGeometry(0.55, 0.72, 40)),
    postit: keep(new THREE.PlaneGeometry(POSTIT, POSTIT)),
    indicator: keep(new THREE.SphereGeometry(0.13, 12, 8)),
    pot: keep(new THREE.CylinderGeometry(0.3, 0.22, 0.42, 14)),
    leaf: keep(new THREE.SphereGeometry(0.2, 8, 6)),
    lampPole: keep(new THREE.CylinderGeometry(0.025, 0.025, 1.5, 8)),
    lampBase: keep(new THREE.CylinderGeometry(0.22, 0.24, 0.04, 16)),
    lampShade: keep(new THREE.CylinderGeometry(0.16, 0.3, 0.34, 18, 1, true)),
    bulb: keep(new THREE.SphereGeometry(0.07, 8, 6)),
    window: keep(new THREE.PlaneGeometry(2.4, 2.8)),
    beam: keep(new THREE.PlaneGeometry(6.5, 2.4)),
  };
  const floorTex = woodFloorTexture();
  const mat = {
    floor: keep(new THREE.MeshStandardMaterial({ map: floorTex, roughness: 0.62, metalness: 0.0 })),
    wall: keep(new THREE.MeshStandardMaterial({ map: paintTexture(), roughness: 0.95 })),
    skirting: std('#fbf8f1', { roughness: 0.5 }),
    deskTop: keep(new THREE.MeshStandardMaterial({ map: deskWoodTexture(), roughness: 0.55 })),
    metal: std('#9aa3af', { metalness: 0.6, roughness: 0.35 }),
    dark: std('#161b26', { roughness: 0.5 }),
    screenOff: std('#0a0f18', { roughness: 0.15, metalness: 0.5 }),
    keyboard: std('#2a303b', { roughness: 0.6 }),
    mug: std('#f5f5f4', { roughness: 0.3 }),
    chair: std('#2f3a4a', { roughness: 0.9 }),
    pants: std('#2b3445', { roughness: 0.85 }),
    shoe: std('#1b1b1f', { roughness: 0.6 }),
    eye: std('#15151a', { roughness: 0.4 }),
    frame: std('#9ca3af', { metalness: 0.3 }),
    pot: std('#e8e2d6', { roughness: 0.7 }),
    leaf: std('#3f8f55', { roughness: 0.8 }),
    divider: std('#5b6b7d', { roughness: 0.95 }),
    trim: std('#3a2a1c', { roughness: 0.6 }),
    lampShade: keep(new THREE.MeshBasicMaterial({ color: '#ffd89a', side: THREE.DoubleSide })),
    bulb: keep(new THREE.MeshBasicMaterial({ color: '#fff3d1' })),
    glass: keep(new THREE.MeshBasicMaterial({ map: skyTexture() })),
    suiteFloor: std('#3d4655', { roughness: 0.9 }),
    suiteRug: std('#6b1f2e', { roughness: 0.95 }),
    suiteRugEdge: std('#c9a24b', { roughness: 0.6 }),
    glassPane: keep(new THREE.MeshStandardMaterial({
      color: '#bfe3f5', transparent: true, opacity: 0.16, roughness: 0.08, metalness: 0.1, depthWrite: false, side: THREE.DoubleSide,
    })),
    halo: keep(new THREE.MeshBasicMaterial({ color: '#fbbf24', transparent: true, opacity: 0.7, depthWrite: false, side: THREE.DoubleSide })),
    windowFrame: std('#f4f1ea', { roughness: 0.5 }),
    beam: keep(new THREE.MeshBasicMaterial({ map: beamTexture(), transparent: true, opacity: 0.28, blending: THREE.AdditiveBlending, depthWrite: false })),
    pool: keep(new THREE.MeshBasicMaterial({ map: glowTexture(), transparent: true, opacity: 0.4, blending: THREE.AdditiveBlending, depthWrite: false })),
  };
  const carpetMap = carpetTexture();
  const carpets = CARPETS.map((c) => keep(new THREE.MeshStandardMaterial({ color: c, map: carpetMap, roughness: 1 })));
  const codeTextures = [41, 42, 43].map(codeTexture);
  const screensOn = codeTextures.map((map) => keep(new THREE.MeshBasicMaterial({ map })));

  const colorCache = new Map();
  /** One shared material per colour (shirts, skin, hair). */
  const colorMaterial = (hex, extra = {}) => {
    const key = `${hex}|${extra.roughness ?? ''}`;
    if (!colorCache.has(key)) colorCache.set(key, std(hex, { roughness: 0.85, ...extra }));
    return colorCache.get(key);
  };
  const hsl = ({ h, s, l }) => `#${new THREE.Color().setHSL(h, s, l).getHexString()}`;

  // ---- Labels: billboards of constant size on screen ---------------------------------------------
  const LABEL_STYLES = { bubble: [512, 160], plate: [512, 128] };
  const BUBBLE_LIFT = 8; // pixels between the head and the tip of the bubble
  const labels = new Set();

  /** A sprite label of `px` pixels high on screen at any zoom. Style: bubble or plate. */
  function addLabel(style, px, priority, maxDist) {
    const [cw, ch] = LABEL_STYLES[style];
    const c = canvasTexture(cw, ch);
    const material = keep(new THREE.SpriteMaterial({ map: c.texture, depthWrite: false, depthTest: false, transparent: true }));
    const sprite = new THREE.Sprite(material);
    sprite.renderOrder = 10;
    // A bubble stands on its anchor point, `lift` pixels above it (updateLabels lowers it under a zone sign).
    const lift = style === 'bubble' ? BUBBLE_LIFT : 0;
    if (style !== 'plate') sprite.center.set(0.5, -lift / px);
    const entry = { sprite, px, priority, maxDist, aspect: cw / ch, anchored: style !== 'plate', lift, c, last: '', zoneKey: '' };
    const redraw = (key, draw) => {
      if (key === entry.last) return;
      entry.last = key;
      c.ctx.clearRect(0, 0, cw, ch);
      draw(c.ctx);
      c.texture.needsUpdate = true;
    };
    entry.setBubble = (line1, line2, accent) => redraw(`${line1}\n${line2}\n${accent}`, (ctx) => {
      roundRect(ctx, 6, 6, 500, 118, 22);
      ctx.fillStyle = 'rgba(13,17,23,0.92)';
      ctx.fill();
      ctx.lineWidth = 5;
      ctx.strokeStyle = accent;
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(232, 122);
      ctx.lineTo(280, 122);
      ctx.lineTo(256, 154);
      ctx.closePath();
      ctx.fillStyle = 'rgba(13,17,23,0.92)';
      ctx.fill();
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 46px system-ui, sans-serif';
      ctx.fillText(wrapLines(ctx, line1, 468, 1)[0] ?? '', 24, 46);
      ctx.fillStyle = accent;
      ctx.font = 'bold 36px system-ui, sans-serif';
      ctx.fillText(wrapLines(ctx, line2, 468, 1)[0] ?? '', 24, 94);
    });
    entry.setPlate = (title, subtitle) => redraw(`${title}|${subtitle}`, (ctx) => {
      roundRect(ctx, 6, 6, 500, 116, 20);
      ctx.fillStyle = 'rgba(13,17,23,0.9)';
      ctx.fill();
      ctx.fillStyle = '#f59e0b';
      ctx.fillRect(6, 24, 10, 80);
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 50px system-ui, sans-serif';
      ctx.fillText(wrapLines(ctx, title, 450, 1)[0] ?? '', 34, 46);
      ctx.fillStyle = '#9da7b3';
      ctx.font = '34px system-ui, sans-serif';
      ctx.fillText(wrapLines(ctx, subtitle, 450, 1)[0] ?? '', 34, 92);
    });
    labels.add(entry);
    return entry;
  }
  function removeLabel(entry) {
    labels.delete(entry);
    entry.sprite.parent?.remove(entry.sprite);
    freeMaterial(entry.sprite.material);
  }

  const tmpVec = new THREE.Vector3();
  const projVec = new THREE.Vector3();
  /** Size every label for constant pixels on screen, then hide the ones that overlap or are far. */
  function updateLabels() {
    const vw = renderer.domElement.clientWidth;
    const vh = renderer.domElement.clientHeight;
    if (!vw || !vh) return;
    const k = (2 * Math.tan((camera.fov * Math.PI) / 360)) / vh;
    const items = [];
    // The zone signs are not labels but they win over them: screen rectangle of each one.
    const signs = new Map();
    for (const zone of zones.values()) {
      let x0 = Infinity;
      let x1 = -Infinity;
      let y0 = Infinity;
      let y1 = -Infinity;
      let behind = false;
      zone.sign.mesh.updateWorldMatrix(true, false);
      for (const [cx, cy] of [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]]) {
        projVec.set(cx, cy, 0);
        zone.sign.mesh.localToWorld(projVec).project(camera);
        if (projVec.z > 1) behind = true;
        const sx = ((projVec.x + 1) / 2) * vw;
        const sy = ((1 - projVec.y) / 2) * vh;
        x0 = Math.min(x0, sx);
        x1 = Math.max(x1, sx);
        y0 = Math.min(y0, sy);
        y1 = Math.max(y1, sy);
      }
      if (!behind) signs.set(zone.key, { x0, x1, y0, y1 });
    }
    for (const entry of labels) {
      const { sprite } = entry;
      if (!sprite.parent) {
        sprite.visible = false;
        continue;
      }
      sprite.getWorldPosition(tmpVec);
      const dist = tmpVec.distanceTo(camera.position);
      const worldH = entry.px * dist * k;
      sprite.scale.set(worldH * entry.aspect, worldH, 1);
      projVec.copy(tmpVec).project(camera);
      const w = entry.px * entry.aspect;
      const h = entry.px;
      const x = ((projVec.x + 1) / 2) * vw;
      const y = ((1 - projVec.y) / 2) * vh;
      if (dist > entry.maxDist || projVec.z > 1 || x < -w || x > vw + w || y < -h || y > vh + h) {
        sprite.visible = false;
        continue;
      }
      if (entry.anchored) {
        entry.lift = bubbleLift({ anchorY: y, x, w, h, sign: signs.get(entry.zoneKey) ?? null, base: BUBBLE_LIFT });
        sprite.center.set(0.5, -entry.lift / entry.px);
      }
      items.push({ id: entry, x, y: entry.anchored ? y - h / 2 - entry.lift : y, w, h, priority: entry.priority });
    }
    const shown = layoutLabels(items, 4, [...blockers, ...signs.values()]);
    for (const item of items) item.id.sprite.visible = shown.has(item.id);
  }

  // ---- Lighting ------------------------------------------------------------------------------
  scene.add(new THREE.HemisphereLight('#fff6e8', '#8a6a4a', 0.95));
  const sun = new THREE.DirectionalLight('#fff0d4', 2.3);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.03;
  scene.add(sun, sun.target);
  const fill = new THREE.DirectionalLight('#ffc98f', 0.55);
  fill.position.set(10, 12, 40);
  scene.add(fill);

  // ---- The room (floor, walls, windows, light shafts) -----------------------------------------------
  const floor = mesh(geo.plane, mat.floor, { shadow: false });
  floor.rotation.x = -Math.PI / 2;
  const backWall = mesh(unitBox, mat.wall, { shadow: false });
  const leftWall = mesh(unitBox, mat.wall, { shadow: false });
  const rightWall = mesh(unitBox, mat.wall, { shadow: false });
  const skirtBack = mesh(unitBox, mat.skirting, { shadow: false });
  const skirtLeft = mesh(unitBox, mat.skirting, { shadow: false });
  const skirtRight = mesh(unitBox, mat.skirting, { shadow: false });
  const windows = new THREE.Group();
  scene.add(floor, backWall, leftWall, rightWall, skirtBack, skirtLeft, skirtRight, windows);
  let shelf = null; // the bookshelf on the left wall, moved with it
  let wallReady = false; // the things on the back wall exist (they are placed by placeWall)

  // The executive office: the back-right corner of the room, closed off by low glass partitions
  // (west and front; the back and right walls are the room's), with its own rug and a big desk, where
  // the CEOs (main sessions with a presence) sit or stand. Local coordinates: x east from the west
  // glass, z from the back wall; layoutRoom keeps it against the right wall (x = room.w / 2 - SUITE_W).
  const SUITE_GLASS_H = 2.6;
  const suite = new THREE.Group();
  const suiteScreens = []; // per slot: the monitor screen
  const suiteChairs = []; // per slot: the chair
  const suiteStations = []; // per slot: monitor, keyboard and chair (slots after the first only show with their CEO)
  scene.add(suite);
  {
    const part = (material, w, h, d, x, y, z, { shadow = false, ghost = false } = {}) => {
      const m = mesh(unitBox, material, { shadow, receive: !ghost });
      m.scale.set(w, h, d);
      m.position.set(x, y, z);
      if (ghost) m.raycast = () => {}; // clicks and hovers go through the glass
      suite.add(m);
      return m;
    };
    const floorPlane = mesh(geo.plane, mat.suiteFloor, { shadow: false });
    floorPlane.rotation.x = -Math.PI / 2;
    floorPlane.scale.set(SUITE_W, SUITE_D, 1);
    floorPlane.position.set(SUITE_W / 2, 0.012, SUITE_D / 2);
    suite.add(floorPlane);
    // Their own rug: deep red with a gold border, so the corner reads as the direction's at a glance.
    const rugEdge = mesh(geo.plane, mat.suiteRugEdge, { shadow: false });
    rugEdge.rotation.x = -Math.PI / 2;
    rugEdge.scale.set(SUITE_W - 1.0, SUITE_D - 1.0, 1);
    rugEdge.position.set(SUITE_W / 2, 0.018, SUITE_D / 2);
    suite.add(rugEdge);
    const rug = mesh(geo.plane, mat.suiteRug, { shadow: false });
    rug.rotation.x = -Math.PI / 2;
    rug.scale.set(SUITE_W - 1.3, SUITE_D - 1.3, 1);
    rug.position.set(SUITE_W / 2, 0.024, SUITE_D / 2);
    suite.add(rug);
    // Glass partitions above a knee wall: towards the office (x = 0) and towards the front (z = SUITE_D).
    part(mat.wall, 0.12, 0.7, SUITE_D, 0, 0.35, SUITE_D / 2);
    part(mat.wall, SUITE_W, 0.7, 0.12, SUITE_W / 2, 0.35, SUITE_D);
    part(mat.glassPane, 0.05, SUITE_GLASS_H - 0.7, SUITE_D, 0, 0.7 + (SUITE_GLASS_H - 0.7) / 2, SUITE_D / 2, { ghost: true });
    part(mat.glassPane, SUITE_W, SUITE_GLASS_H - 0.7, 0.05, SUITE_W / 2, 0.7 + (SUITE_GLASS_H - 0.7) / 2, SUITE_D, { ghost: true });
    for (const z of [0, SUITE_D / 2, SUITE_D]) part(mat.windowFrame, 0.12, SUITE_GLASS_H, 0.12, 0, SUITE_GLASS_H / 2, z);
    for (const x of [SUITE_W / 3, (2 * SUITE_W) / 3, SUITE_W]) part(mat.windowFrame, 0.12, SUITE_GLASS_H, 0.12, x, SUITE_GLASS_H / 2, SUITE_D);
    part(mat.windowFrame, 0.14, 0.12, SUITE_D, 0, SUITE_GLASS_H - 0.06, SUITE_D / 2);
    part(mat.windowFrame, SUITE_W, 0.12, 0.14, SUITE_W / 2, SUITE_GLASS_H - 0.06, SUITE_D);
    // The big desk, along z, with a monitor and a chair for each of the MAX_CEOS slots.
    part(mat.deskTop, 1.4, 0.07, 5.6, CEO_DESK_X, 0.76, SUITE_D / 2, { shadow: true });
    for (const [x, z] of [[-0.6, -2.6], [0.6, -2.6], [-0.6, 2.6], [0.6, 2.6]]) {
      part(mat.metal, 0.06, 0.74, 0.06, CEO_DESK_X + x, 0.37, SUITE_D / 2 + z, { shadow: true });
    }
    CEO_SLOT_Z.slice(0, MAX_CEOS).forEach((dz, slot) => {
      const station = new THREE.Group();
      station.position.set(CEO_DESK_X, 0, SUITE_D / 2 + dz);
      const stand = mesh(geo.standBase, mat.metal);
      stand.position.set(-0.1, 0.8, 0);
      const neck = mesh(geo.neck, mat.metal);
      neck.position.set(-0.1, 0.94, 0);
      const bezel = mesh(geo.bezel, mat.dark);
      bezel.rotation.y = Math.PI / 2;
      bezel.position.set(-0.1, 1.2, 0);
      const screen = new THREE.Mesh(geo.screen, mat.screenOff);
      screen.rotation.y = Math.PI / 2;
      screen.position.set(-0.07, 1.2, 0);
      const keyboard = mesh(geo.keyboard, mat.keyboard, { shadow: false });
      keyboard.rotation.y = Math.PI / 2;
      keyboard.position.set(0.45, 0.81, 0);
      const chair = new THREE.Group();
      const seat = mesh(geo.seat, mat.chair);
      seat.position.y = 0.44;
      const back = mesh(geo.chairBack, mat.chair);
      back.position.set(0, 0.5, 0.25);
      const post = mesh(geo.chairPost, mat.metal);
      post.position.y = 0.26;
      const star = mesh(geo.chairBase, mat.dark);
      star.position.y = 0.06;
      chair.add(seat, back, post, star);
      chair.rotation.y = Math.PI / 2; // its back to the east, the seat facing the desk
      chair.position.set(1.35, 0, 0);
      station.add(stand, neck, bezel, screen, keyboard, chair);
      station.visible = slot === 0;
      suite.add(station);
      suiteStations.push(station);
      suiteScreens.push(screen);
      suiteChairs.push(chair);
    });
    addPlant(suite, SUITE_W - 0.8, 0.9, 99);
    addPlant(suite, 1.0, SUITE_D - 0.8, 100);
  }

  function buildWindow(side, z) {
    const group = new THREE.Group();
    const glass = decor(new THREE.Mesh(geo.window, mat.glass));
    glass.position.z = 0.01;
    group.add(glass);
    const bar = (w, h, x, y) => {
      const b = mesh(unitBox, mat.windowFrame, { shadow: false });
      b.scale.set(w, h, 0.1);
      b.position.set(x, y, 0.06);
      group.add(b);
    };
    bar(2.6, 0.12, 0, 1.46);
    bar(2.6, 0.12, 0, -1.46);
    bar(0.12, 3, -1.25, 0);
    bar(0.12, 3, 1.25, 0);
    bar(0.07, 2.8, 0, 0);
    bar(2.4, 0.07, 0, 0.3);
    const sill = mesh(unitBox, mat.windowFrame, { shadow: false });
    sill.scale.set(2.9, 0.08, 0.3);
    sill.position.set(0, -1.52, 0.15);
    group.add(sill);
    group.position.set(side * (room.w / 2 - 0.02), 4.1, z);
    group.rotation.y = side < 0 ? Math.PI / 2 : -Math.PI / 2;
    windows.add(group);
    const beamGroup = new THREE.Group();
    const beam = decor(new THREE.Mesh(geo.beam, mat.beam));
    beam.rotation.x = -Math.PI / 2;
    beam.position.set(geo.beam.parameters.width / 2, 0.03, 0);
    beamGroup.add(beam);
    beamGroup.position.set(side * (room.w / 2 - 0.05), 0, z);
    beamGroup.rotation.y = side < 0 ? -0.35 : Math.PI + 0.35;
    windows.add(beamGroup);
  }

  /** Set the size of the room (see roomSize in logic.js) and move everything that depends on it. */
  function layoutRoom(w, d) {
    if (w === room.w && d === room.d && windows.children.length) return;
    room.w = w;
    room.d = d;
    floor.scale.set(w, d, 1);
    floor.position.set(0, 0, d / 2);
    floorTex.repeat.set(w / 4, d / 4);
    backWall.scale.set(w + 0.8, WALL_H, 0.4);
    backWall.position.set(0, WALL_H / 2, BACK_Z - 0.2);
    for (const [wall, side] of [[leftWall, -1], [rightWall, 1]]) {
      wall.scale.set(0.4, WALL_H, d + 0.4);
      wall.position.set(side * (w / 2 + 0.2), WALL_H / 2, d / 2 - 0.2);
    }
    suite.position.set(w / 2 - SUITE_W, 0, 0);
    skirtBack.scale.set(w, 0.28, 0.06);
    skirtBack.position.set(0, 0.14, BACK_Z + 0.03);
    for (const [skirt, side] of [[skirtLeft, -1], [skirtRight, 1]]) {
      skirt.scale.set(0.06, 0.28, d);
      skirt.position.set(side * (w / 2 - 0.03), 0.14, d / 2);
    }
    windows.clear();
    for (const z of windowZs(-1, d)) buildWindow(-1, z);
    for (const z of windowZs(1, d)) buildWindow(1, z);
    if (shelf) shelf.position.x = -w / 2 + 0.6;
    if (wallReady) placeWall(w);
    sun.position.set(-w / 2 + 4, 26, d * 0.6);
    sun.target.position.set(0, 0, d * 0.45);
    Object.assign(sun.shadow.camera, { left: -w * 0.7, right: w / 2 + 2, top: d * 0.8, bottom: -d * 0.8, near: 1, far: 90 });
    sun.shadow.camera.updateProjectionMatrix();
  }
  layoutRoom(ROOM_MIN_W, ROOM_MIN_D);

  // Whiteboard: frame, header texture with the columns, post-its in front. Everything on the back
  // wall sits flat against it (the wall surface is at z = 0): frame 0.06 deep, face and post-its just in front.
  const boardFrame = mesh(unitBox, mat.frame, { shadow: false });
  boardFrame.position.set(BOARD.x, BOARD.y, BACK_Z + 0.03);
  const boardHeader = canvasTexture(1100, 250);
  const boardFace = new THREE.Mesh(geo.plane, keep(new THREE.MeshStandardMaterial({ map: boardHeader.texture, roughness: 0.5 })));
  boardFace.position.set(BOARD.x, BOARD.y, BACK_Z + 0.065);
  boardFrame.userData.pick = { type: 'tasks' };
  boardFace.userData.pick = { type: 'tasks' };
  scene.add(boardFrame, boardFace);
  const postits = new Map();

  // Clock and routine calendar.
  const clock = new THREE.Group();
  clock.position.set(CALENDAR.x, CALENDAR.y + CALENDAR.h / 2 + 1.5, BACK_Z + 0.02);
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
  const hourHand = new THREE.Mesh(unitBox, handMaterial);
  hourHand.scale.set(0.08, 0.55, 0.02);
  const minuteHand = new THREE.Mesh(unitBox, handMaterial);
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
  calendar.position.set(CALENDAR.x, CALENDAR.y, BACK_Z + 0.03);
  calendar.userData.pick = { type: 'routines' };
  scene.add(calendar);

  const box = (w, h, d, material, x, y, z) => {
    const m = mesh(unitBox, material);
    m.scale.set(w, h, d);
    m.position.set(x, y, z);
    return m;
  };
  /** A piece of furniture against a wall that opens a panel, with a plate above it. */
  function furniture(pick, title, subtitle, x, z, rotationY, build) {
    const group = new THREE.Group();
    build(group);
    group.position.set(x, 0, z);
    group.rotation.y = rotationY;
    group.userData.pick = { type: pick };
    const plate = addLabel('plate', 44, 30, 70);
    plate.setPlate(title, subtitle);
    plate.sprite.position.set(0, 3.4, 0);
    group.add(plate.sprite);
    scene.add(group);
    return group;
  }
  // Reports: a filing cabinet with three drawers.
  const cabinet = furniture('reports', 'Reports', 'filing cabinet', 15, BACK_Z + 0.7, 0, (g) => {
    const steel = std('#64748b', { metalness: 0.3 });
    const drawer = std('#94a3b8', { metalness: 0.3 });
    g.add(box(1.4, 2.4, 1.1, steel, 0, 1.2, 0));
    for (let i = 0; i < 3; i += 1) {
      g.add(box(1.2, 0.62, 0.05, drawer, 0, 0.5 + i * 0.75, 0.56));
      g.add(box(0.4, 0.06, 0.08, mat.metal, 0, 0.62 + i * 0.75, 0.62));
    }
  });
  // Run history: a server rack with blinking lights.
  const rackLights = [];
  const rack = furniture('runs', 'Runs', 'history of agents and routines', 19.5, BACK_Z + 0.8, 0, (g) => {
    const unit = std('#1f2937');
    g.add(box(1.6, 3.2, 1.3, mat.dark, 0, 1.6, 0));
    const green = keep(new THREE.MeshBasicMaterial({ color: '#22c55e' }));
    const blue = keep(new THREE.MeshBasicMaterial({ color: '#3b82f6' }));
    for (let i = 0; i < 8; i += 1) {
      const light = new THREE.Mesh(geo.indicator, i % 3 ? green : blue);
      light.scale.setScalar(0.35);
      light.position.set(-0.5 + (i % 2) * 0.25, 0.5 + Math.floor(i / 2) * 0.7, 0.67);
      rackLights.push(light);
      g.add(light);
      g.add(box(1.3, 0.5, 0.04, unit, 0.1, 0.5 + Math.floor(i / 2) * 0.7, 0.66));
    }
  });
  // Memory: a bookshelf on the left wall.
  shelf = furniture('memory', 'Memory', 'notes for the agents', -room.w / 2 + 0.6, 6, Math.PI / 2, (g) => {
    const wood = std('#8b5e3c');
    g.add(box(3.2, 0.1, 0.8, wood, 0, 0.05, 0), box(3.2, 0.1, 0.8, wood, 0, 2.6, 0));
    g.add(box(0.1, 2.6, 0.8, wood, -1.55, 1.3, 0), box(0.1, 2.6, 0.8, wood, 1.55, 1.3, 0));
    for (let shelfIndex = 0; shelfIndex < 3; shelfIndex += 1) {
      g.add(box(3.1, 0.06, 0.78, wood, 0, 0.85 * shelfIndex + 0.1, 0));
      for (let i = 0; i < 9; i += 1) {
        const book = colorMaterial(`#${new THREE.Color().setHSL(((shelfIndex * 9 + i) * 0.13) % 1, 0.5, 0.45).getHexString()}`);
        const h = 0.5 + ((i * 7 + shelfIndex) % 4) * 0.06;
        g.add(box(0.22, h, 0.55, book, -1.3 + i * 0.32, 0.85 * shelfIndex + 0.13 + h / 2, 0));
      }
    }
  });

  /** Place the wall furniture for a room `w` wide (wallLayout) and remember the board size. */
  let postitsPerRow = 6;
  function placeWall(w) {
    const l = wallLayout(w, { reserveRight: SUITE_W });
    BOARD.x = l.board.x;
    BOARD.w = l.board.w;
    BOARD.h = l.board.h;
    BOARD.y = l.board.y;
    postitsPerRow = l.perRow;
    boardFrame.scale.set(BOARD.w + 0.3, BOARD.h + 0.3, 0.06);
    boardFrame.position.set(BOARD.x, BOARD.y, BACK_Z + 0.03);
    boardFace.scale.set(BOARD.w, BOARD.h, 1);
    boardFace.position.set(BOARD.x, BOARD.y, BACK_Z + 0.065);
    CALENDAR.x = l.calendar.x;
    calendar.position.x = CALENDAR.x;
    clock.position.x = CALENDAR.x;
    cabinet.position.x = l.cabinet.x;
    rack.position.x = l.rack.x;
  }
  wallReady = true;
  placeWall(room.w);

  // ---- Zones, desks and people ------------------------------------------------------------
  const zones = new Map(); // key -> {key, name, order, group, rug, sign, desks, seats, depth}
  const people = new Map(); // run id -> person

  function makeDesk(index) {
    const group = new THREE.Group();
    const col = index % 2;
    const row = Math.floor(index / 2);
    group.position.set(col ? 2.3 : -2.3, 0, ZONE_HEAD + 0.9 + row * ZONE_ROW_D);
    const top = mesh(geo.deskTop, mat.deskTop);
    top.position.y = 0.74;
    group.add(top);
    for (const [x, z] of [[-0.84, -0.38], [0.84, -0.38], [-0.84, 0.38], [0.84, 0.38]]) {
      const leg = mesh(geo.deskLeg, mat.metal);
      leg.position.set(x, 0.37, z);
      group.add(leg);
    }
    const base = mesh(geo.standBase, mat.metal);
    base.position.set(0, 0.8, -0.2);
    const neck = mesh(geo.neck, mat.metal);
    neck.position.set(0, 0.94, -0.2);
    const bezel = mesh(geo.bezel, mat.dark);
    bezel.position.set(0, 1.2, -0.2);
    const screen = new THREE.Mesh(geo.screen, mat.screenOff);
    screen.position.set(0, 1.2, -0.17);
    const keyboard = mesh(geo.keyboard, mat.keyboard, { shadow: false });
    keyboard.position.set(0, 0.8, 0.2);
    const mouse = mesh(geo.mouse, mat.keyboard, { shadow: false });
    mouse.rotation.x = Math.PI / 2;
    mouse.position.set(0.4, 0.795, 0.2);
    const mug = mesh(geo.mug, mat.mug, { shadow: false });
    mug.position.set(-0.65, 0.84, 0.05);
    const handle = mesh(geo.mugHandle, mat.mug, { shadow: false });
    handle.position.set(-0.61, 0.84, 0.05);
    group.add(base, neck, bezel, screen, keyboard, mouse, mug, handle);
    const chair = new THREE.Group();
    const seat = mesh(geo.seat, mat.chair);
    seat.position.y = 0.44;
    const back = mesh(geo.chairBack, mat.chair);
    back.position.set(0, 0.5, 0.25);
    const post = mesh(geo.chairPost, mat.metal);
    post.position.y = 0.26;
    const star = mesh(geo.chairBase, mat.dark);
    star.position.y = 0.06;
    chair.add(seat, back, post, star);
    chair.position.set(0, 0, 1.0);
    group.add(chair);
    return { group, screen, chair, index, col, runId: null };
  }

  function setDeskScreen(desk, working, variant) {
    desk.screen.material = working ? screensOn[variant % screensOn.length] : mat.screenOff;
  }
  function setDeskChair(desk, state) {
    // Seated: tucked in. Empty: slightly out.
    if (state === 'working') desk.chair.position.set(0, 0, 0.8);
    else desk.chair.position.set(0, 0, 1.0);
    desk.chair.rotation.y = state === 'working' ? 0 : 0.25;
  }

  function addPlant(group, x, z, seed) {
    const plant = new THREE.Group();
    const pot = mesh(geo.pot, mat.pot);
    pot.position.y = 0.21;
    plant.add(pot);
    const r = rng(seed);
    for (let i = 0; i < 7; i += 1) {
      const leaf = mesh(geo.leaf, mat.leaf, { receive: false });
      const a = (i / 7) * Math.PI * 2 + r();
      leaf.scale.set(0.5, 2.2 + r() * 0.9, 0.35);
      leaf.position.set(Math.cos(a) * 0.14, 0.75, Math.sin(a) * 0.14);
      leaf.rotation.set(Math.sin(a) * 0.5, a, -Math.cos(a) * 0.5);
      plant.add(leaf);
    }
    plant.position.set(x, 0, z);
    group.add(plant);
  }

  function addLamp(group, x, z) {
    const lamp = new THREE.Group();
    const base = mesh(geo.lampBase, mat.dark, { receive: false });
    base.position.y = 0.02;
    const pole = mesh(geo.lampPole, mat.metal, { receive: false });
    pole.position.y = 0.78;
    const shade = decor(new THREE.Mesh(geo.lampShade, mat.lampShade));
    shade.position.y = 1.6;
    const bulb = decor(new THREE.Mesh(geo.bulb, mat.bulb));
    bulb.position.y = 1.55;
    const pool = decor(new THREE.Mesh(geo.plane, mat.pool));
    pool.scale.set(5.5, 5.5, 1);
    pool.rotation.x = -Math.PI / 2;
    pool.position.y = 0.04;
    lamp.add(base, pole, shade, bulb, pool);
    lamp.position.set(x, 0, z);
    group.add(lamp);
  }

  /**
   * The zone's sign: a physical plate on the front of the back screen (a plane, not a billboard),
   * readable up close. The name is the big text; only the "N working" pill is coloured.
   */
  function makeZoneSign() {
    const c = canvasTexture(1640, 240);
    const material = keep(new THREE.MeshBasicMaterial({ map: c.texture, toneMapped: false }));
    const plane = new THREE.Mesh(geo.plane, material);
    plane.scale.set(ZONE_SIGN.w, ZONE_SIGN.h, 1);
    plane.position.set(0, ZONE_SIGN.y, 0.35 + 0.05 + 0.012);
    plane.raycast = () => {};
    let last = '';
    const { ctx } = c;
    const measure = (text, size, weight = 'bold') => {
      ctx.font = `${weight} ${size}px system-ui, sans-serif`;
      return ctx.measureText(text).width;
    };
    return {
      mesh: plane,
      setSign(name, working, open) {
        const key = `${name}|${working}|${open}`;
        if (key === last) return;
        last = key;
        const accent = working ? STATUS_COLORS.running : '#6b7280';
        ctx.clearRect(0, 0, 1640, 240);
        roundRect(ctx, 6, 6, 1628, 228, 36);
        ctx.fillStyle = '#10151d';
        ctx.fill();
        ctx.lineWidth = 8;
        ctx.strokeStyle = accent;
        ctx.stroke();
        ctx.textBaseline = 'middle';
        ctx.textAlign = 'left';
        // Right side: the pill sized to its text, then the open count; the name gets what is left.
        const pillText = `${working} working`;
        const pill = fitPill(measure(pillText, 80), { pad: 36 });
        const openText = `${open} open`;
        const openW = measure(openText, 56, 'normal');
        const right = 1640 - 48;
        const pillX = right - pill.width;
        const openX = pillX - 36 - openW;
        const nameMax = openX - 48 - 56;
        const { px } = fitFontSize((t, size) => measure(t, size), name, nameMax, 130, 56);
        ctx.font = `bold ${px}px system-ui, sans-serif`;
        ctx.fillStyle = '#f3f6fa';
        ctx.fillText(wrapLines(ctx, name, nameMax, 1)[0] ?? '', 56, 124);
        ctx.font = '56px system-ui, sans-serif';
        ctx.fillStyle = '#9da7b3';
        ctx.fillText(openText, openX, 126);
        roundRect(ctx, pillX, 60, pill.width, 120, 60);
        ctx.fillStyle = accent;
        ctx.fill();
        ctx.font = 'bold 80px system-ui, sans-serif';
        ctx.fillStyle = '#ffffff';
        ctx.fillText(pillText, pillX + pill.textX, 124);
        c.texture.needsUpdate = true;
      },
    };
  }

  function makeZone(key, name) {
    const group = new THREE.Group();
    const rug = mesh(geo.plane, carpets[hashOf(key) % carpets.length], { shadow: false });
    rug.rotation.x = -Math.PI / 2;
    group.add(rug);
    // A low screen at the back of the zone separates it from the next one.
    const divider = mesh(unitBox, mat.divider);
    divider.scale.set(ZONE_W - 1.2, 1.8, 0.1);
    divider.position.set(0, 0.9, 0.35);
    const trim = mesh(unitBox, mat.trim, { shadow: false });
    trim.scale.set(ZONE_W - 1.1, 0.06, 0.14);
    trim.position.set(0, 1.8, 0.35);
    group.add(divider, trim);
    addPlant(group, -ZONE_W / 2 + 0.7, 0.9, hashOf(key));
    addLamp(group, ZONE_W / 2 - 0.7, 0.9);
    const sign = makeZoneSign();
    group.add(sign.mesh);
    scene.add(group);
    return { key, name, group, rug, sign, desks: [], seats: new Map(), depth: 0 };
  }

  /** Give the zone `count` desks (two columns, rows towards the front) and size its rug. */
  function sizeZone(zone, count) {
    while (zone.desks.length < count) {
      const desk = makeDesk(zone.desks.length);
      zone.group.add(desk.group);
      zone.desks.push(desk);
    }
    while (zone.desks.length > count) {
      const desk = zone.desks.pop();
      zone.group.remove(desk.group);
    }
    zone.depth = ZONE_HEAD + (count / 2) * ZONE_ROW_D + 0.6;
    zone.rug.scale.set(ZONE_W - 0.2, zone.depth, 1);
    zone.rug.position.set(0, 0.01, zone.depth / 2);
  }

  function removeZone(zone) {
    for (const [id, person] of [...people]) if (person.zoneKey === zone.key) removePerson(id);
    freeMaterial(zone.sign.mesh.material);
    scene.remove(zone.group);
    zones.delete(zone.key);
  }

  // ---- People ---------------------------------------------------------------------------------
  /**
   * The body of a person (agent or CEO) from a look (see appearanceOf and ceoLook): {group, body,
   * headPivot, arms, legs}. `seed` varies the little details. A look with a `jacket` is a suit: jacket,
   * trousers, white shirt and tie. The figure stands at the origin, facing -z.
   */
  function makeFigure(look, seed) {
    const shirt = colorMaterial(hsl(look.shirt));
    const suit = look.jacket ? colorMaterial(look.jacket, { roughness: 0.7 }) : null;
    const skin = colorMaterial(look.skin, { roughness: 0.65 });
    const hair = colorMaterial(look.hairColor, { roughness: 0.9 });
    const group = new THREE.Group();
    const model = new THREE.Group();
    model.scale.setScalar(0.85);
    const body = new THREE.Group();
    model.add(body);
    group.add(model);

    const torso = mesh(geo.torso, shirt);
    torso.position.y = 1.29;
    body.add(torso);
    if (look.vest) {
      const vest = mesh(geo.vest, colorMaterial(hsl(look.vest)));
      vest.position.y = 1.32;
      body.add(vest);
    }
    if (suit) {
      const jacket = mesh(geo.jacket, suit);
      jacket.position.y = 1.29;
      body.add(jacket);
      const front = mesh(unitBox, shirt, { shadow: false });
      front.scale.set(0.17, 0.26, 0.02);
      front.position.set(0, 1.52, -0.25);
      const tie = mesh(geo.tie, colorMaterial(look.tie ?? '#b91c1c', { roughness: 0.6 }), { shadow: false });
      tie.position.set(0, 1.4, -0.258);
      body.add(front, tie);
    }
    const neck = mesh(geo.neckP, skin, { shadow: false });
    neck.position.y = 1.72;
    body.add(neck);

    // The head turns (nods, looks around) on its own pivot. The face looks towards -z.
    const headPivot = new THREE.Group();
    headPivot.position.y = 1.92;
    const head = mesh(geo.head, skin);
    headPivot.add(head);
    for (const x of [-0.07, 0.07]) {
      const eye = mesh(geo.eye, mat.eye, { shadow: false, receive: false });
      eye.position.set(x, 0.02, -0.18);
      headPivot.add(eye);
    }
    const addHair = (geometry, x, y, z, rotX = 0) => {
      const h = mesh(geometry, hair, { receive: false });
      h.position.set(x, y, z);
      h.rotation.x = rotX;
      headPivot.add(h);
      return h;
    };
    if (look.hairStyle === 'short') addHair(geo.hairCap, 0, 0.005, 0.01, 0.35);
    if (look.hairStyle === 'long') {
      addHair(geo.hairCap, 0, 0.005, 0.01, 0.35);
      addHair(geo.hairLong, 0, -0.1, 0.13);
    }
    if (look.hairStyle === 'bun') {
      addHair(geo.hairCap, 0, 0.005, 0.01, 0.35);
      addHair(geo.hairBun, 0, 0.2, 0.1);
    }
    if (look.hairStyle === 'curly') addHair(geo.hairCurl, 0, 0.05, 0.03).scale.set(1, 0.7, 1);
    if (look.accessory === 'glasses') {
      for (const x of [-0.075, 0.075]) {
        const lens = mesh(geo.glass, mat.dark, { shadow: false, receive: false });
        lens.position.set(x, 0.03, -0.19);
        headPivot.add(lens);
      }
    }
    if (look.accessory === 'headband') {
      const band = mesh(geo.band, colorMaterial(hsl({ h: (hashOf(seed) % 360) / 360, s: 0.8, l: 0.55 })), { shadow: false });
      band.rotation.x = Math.PI / 2;
      band.position.y = 0.07;
      headPivot.add(band);
    }
    body.add(headPivot);

    // Arms hang from the shoulders: shoulder pivot -> elbow pivot -> forearm and hand.
    const arms = [-1, 1].map((side) => {
      const shoulder = new THREE.Group();
      shoulder.position.set(side * 0.31, 1.55, 0);
      const upper = mesh(geo.upperArm, suit ?? shirt);
      upper.position.y = -0.16;
      const elbow = new THREE.Group();
      elbow.position.y = -0.32;
      const fore = mesh(geo.foreArm, suit ?? skin);
      fore.position.y = -0.15;
      const hand = mesh(geo.hand, skin, { shadow: false });
      hand.position.y = -0.31;
      elbow.add(fore, hand);
      shoulder.add(upper, elbow);
      body.add(shoulder);
      return { shoulder, elbow };
    });
    // Legs: hip pivot -> knee pivot.
    const legs = [-1, 1].map((side) => {
      const hip = new THREE.Group();
      hip.position.set(side * 0.11, 0.93, 0);
      const upper = mesh(geo.upperLeg, suit ?? mat.pants);
      upper.position.y = -0.26;
      const knee = new THREE.Group();
      knee.position.y = -0.52;
      const lower = mesh(geo.lowerLeg, suit ?? mat.pants);
      lower.position.y = -0.205;
      const shoe = mesh(geo.shoe, mat.shoe, { shadow: false });
      shoe.position.set(0, -0.4, -0.05);
      knee.add(lower, shoe);
      hip.add(upper, knee);
      body.add(hip);
      return { hip, knee };
    });

    return { group, body, headPivot, arms, legs };
  }

  /** The ring on the floor that marks the agents (and the CEO) a hover points at; the animation loop pulses it. */
  function makeHalo() {
    const halo = new THREE.Mesh(geo.halo, mat.halo);
    halo.rotation.x = -Math.PI / 2;
    halo.position.set(0, 0.05, 0.08);
    halo.visible = false;
    halo.raycast = () => {};
    return halo;
  }

  function makePerson(p) {
    const { run } = p;
    const figure = makeFigure(appearanceOf(run, p.n, p.count), run.id);
    const { group } = figure;
    const halo = makeHalo();
    group.add(halo);
    // One bubble over the head: persona #n, repository and time.
    const label = addLabel('bubble', 72, 40, 110);
    label.sprite.position.y = 1.95;
    group.add(label.sprite);
    group.userData.pick = { type: 'run', id: run.id };
    return {
      id: run.id, ...figure, label, halo, run, p, state: null, desk: null, zoneKey: '', zoneName: '',
      phase: (hashOf(run.id) % 100) / 16, variant: hashOf(run.id),
    };
  }

  function removePerson(runId) {
    const person = people.get(runId);
    if (!person) return;
    person.group.parent?.remove(person.group);
    removeLabel(person.label);
    if (person.desk) {
      person.desk.runId = null;
      setDeskScreen(person.desk, false, 0);
      setDeskChair(person.desk, null);
    }
    people.delete(runId);
  }

  /** Everybody drawn is working: seated at the desk, typing (the animation loop moves the limbs). */
  function poseFor(person) {
    const { desk } = person;
    person.body.position.y = -0.34;
    for (const leg of person.legs) {
      leg.hip.rotation.x = Math.PI / 2;
      leg.knee.rotation.x = -Math.PI / 2;
    }
    for (const arm of person.arms) {
      arm.shoulder.rotation.x = 0.5;
      arm.elbow.rotation.x = 1.0;
    }
    person.group.position.set(0, 0, 0.72);
    person.group.rotation.y = 0;
    person.body.rotation.set(0, 0, 0);
    person.headPivot.rotation.set(0, 0, 0);
    setDeskScreen(desk, true, person.variant);
    setDeskChair(desk, 'working');
  }

  /** Label texts that change with time (elapsed, "n min ago"); cheap, called every second. */
  function refreshPersonText(person, now) {
    const { run } = person;
    const where = run.repo || person.zoneName;
    person.label.setBubble(`${person.p.label} · ${where}`, `${formatElapsed(now - parseTime(run.started_at))} · working`, STATUS_COLORS.running);
  }

  function updatePerson(person, p, zone, now) {
    person.p = p;
    person.run = p.run;
    person.zoneName = zone.name;
    person.label.zoneKey = zone.key;
    if (person.state !== p.state) poseFor(person);
    person.state = p.state;
    refreshPersonText(person, now);
  }

  // ---- CEOs: the main sessions with a presence, in the executive office --------------------------
  const ceos = new Map(); // session -> figure
  const ceoPresence = new Map(); // session -> the presence as the API gave it (agents, events)
  let ceoSeats = new Map(); // session -> slot, stable while the session stays
  let ceoList = []; // selectCeos(...).ceos
  let ceoHidden = 0;
  let highlighted = null; // session whose agents are marked
  const suitePlate = addLabel('plate', 44, 30, 70);
  suitePlate.sprite.position.set(SUITE_W / 2, 3.4, SUITE_D / 2);
  suite.add(suitePlate.sprite);
  suitePlate.setPlate('Direction', 'nobody in');

  /** Seated and typing at the big desk (busy) or standing by the glass, still (idle). */
  function poseCeo(f) {
    const seated = f.c.state === 'busy';
    const at = ceoPlacement(f.c.state, f.slot);
    f.group.position.set(at.x, 0, at.z);
    f.group.rotation.y = at.rotY;
    f.body.position.y = seated ? -0.34 : 0;
    for (const leg of f.legs) {
      leg.hip.rotation.x = seated ? Math.PI / 2 : 0;
      leg.knee.rotation.x = seated ? -Math.PI / 2 : 0;
    }
    for (const arm of f.arms) {
      arm.shoulder.rotation.x = seated ? 0.5 : 0.04;
      arm.elbow.rotation.x = seated ? 1.0 : 0.12;
    }
    f.body.rotation.set(0, 0, 0);
    f.headPivot.rotation.set(0, 0, 0);
    suiteScreens[f.slot].material = seated ? screensOn[f.variant % screensOn.length] : mat.screenOff;
    suiteChairs[f.slot].position.x = seated ? 1.05 : 1.45;
  }

  function makeCeo(c, slot) {
    const figure = makeFigure(ceoLook(c.session), c.session);
    const halo = makeHalo();
    figure.group.add(halo);
    const label = addLabel('bubble', 72, 50, 140);
    label.sprite.position.y = 1.95;
    figure.group.add(label.sprite);
    figure.group.userData.pick = { type: 'ceo', id: c.session };
    suite.add(figure.group);
    return { ...figure, halo, label, c, slot, state: null, phase: (hashOf(c.session) % 100) / 16, variant: hashOf(c.session) };
  }

  function removeCeo(session) {
    const f = ceos.get(session);
    if (!f) return;
    f.group.parent?.remove(f.group);
    removeLabel(f.label);
    suiteScreens[f.slot].material = mat.screenOff;
    ceos.delete(session);
  }

  function refreshCeoText(f) {
    f.label.setBubble(`CEO · ${f.c.label}`, `${f.c.state} · ${f.c.text}`, f.c.state === 'busy' ? '#f59e0b' : '#9ca3af');
  }

  /** Draw one CEO per live presence (at most MAX_CEOS); the slot of each stays while it stays. */
  function applyCeos() {
    const selected = selectCeos(state.presence, { max: MAX_CEOS });
    ceoList = selected.ceos;
    ceoHidden = selected.hidden;
    ceoPresence.clear();
    for (const entry of state.presence) ceoPresence.set(entry.session, entry);
    const sessions = ceoList.map((c) => c.session);
    for (const session of [...ceos.keys()]) if (!sessions.includes(session)) removeCeo(session);
    ceoSeats = assignSeats(ceoSeats, sessions, 1).seats;
    for (const c of ceoList) {
      const slot = ceoSeats.get(c.session);
      let f = ceos.get(c.session);
      if (f && f.slot !== slot) {
        removeCeo(c.session);
        f = null;
      }
      if (!f) {
        f = makeCeo(c, slot);
        ceos.set(c.session, f);
      }
      f.c = c;
      if (f.state !== c.state) {
        f.state = c.state;
        poseCeo(f);
      }
      refreshCeoText(f);
    }
    suiteStations.forEach((station, slot) => {
      station.visible = slot === 0 || [...ceos.values()].some((f) => f.slot === slot);
    });
    suitePlate.setPlate('Direction', ceoList.length
      ? `${ceoList.length} CEO${ceoList.length === 1 ? '' : 's'}${ceoHidden ? ` (+${ceoHidden})` : ''} in`
      : 'nobody in');
    setHighlight(highlighted);
  }

  /** Mark the agents a CEO directs (and the CEO) with a ring on the floor; null clears it. */
  function setHighlight(session) {
    highlighted = session && ceos.has(session) ? session : null;
    const ids = ceoAgentSet(ceoList, highlighted);
    for (const person of people.values()) person.halo.visible = ids.has(person.id);
    for (const [name, f] of ceos) f.halo.visible = name === highlighted;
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
      list.slice(0, postitsPerRow * 3).forEach((task, i) => {
        const x = BOARD.x - BOARD.w / 2 + col * colW + 0.75 + (i % postitsPerRow) * 1.1;
        const y = BOARD.y + BOARD.h / 2 - 1.15 - Math.floor(i / postitsPerRow) * 1.2;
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
      postit.mesh.position.set(x, y, BACK_Z + 0.08);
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

  // ---- Camera: framing and flights ------------------------------------------------------------
  let fly = null;
  let userMoved = false;
  const frames = { busy: null, all: null };
  let framedKey = '';

  function flyTo(position, target, instant = false) {
    if (instant || reducedMotion) {
      camera.position.set(position.x, position.y, position.z);
      controls.target.set(target.x, target.y, target.z);
      controls.update();
      fly = null;
      return;
    }
    fly = {
      start: performance.now(), duration: 700,
      p0: camera.position.clone(), t0: controls.target.clone(),
      p1: new THREE.Vector3(position.x, position.y, position.z), t1: new THREE.Vector3(target.x, target.y, target.z),
    };
  }

  function frameCamera(kind, instant = false) {
    const box = frames[kind] ?? frames.all;
    if (!box) return;
    // The HUD (left) and the side panel (right) cover part of the view: fit the box in what is left.
    measureBlockers();
    const inset = viewInsets(blockers, renderer.domElement.clientWidth);
    const f = frameBox(box, {
      fov: camera.fov, aspect: camera.aspect, insetLeft: inset.left, insetRight: inset.right, margin: kind === 'all' ? 0.2 : 1.5,
    });
    flyTo(f.position, f.target, instant);
  }

  function focusPerson(id) {
    const person = people.get(id);
    if (!person) return;
    scene.updateMatrixWorld(true);
    const at = new THREE.Vector3();
    person.group.getWorldPosition(at);
    at.y = 1.2;
    flyTo({ x: at.x, y: at.y + 3.2, z: at.z + 6.5 }, at);
    ui.open('run', id);
  }

  function focusCeo(session) {
    const f = ceos.get(session);
    if (!f) return;
    scene.updateMatrixWorld(true);
    const at = new THREE.Vector3();
    f.group.getWorldPosition(at);
    at.y = 1.2;
    flyTo({ x: at.x - 5.5, y: at.y + 3.4, z: at.z + 6.5 }, at);
    ui.open('ceo', session);
  }

  // ---- Applying data -----------------------------------------------------------------------
  const state = { tasks: [], runs: [], routines: [], presence: [], tasksError: null, updated: null, error: null, hiddenZones: 0 };

  function applyData() {
    const { tasks, runs, routines } = state;
    const now = Date.now();
    // Zones: one per repository in the run history and per routine project (planZones), in a stable
    // order, whether anybody works there or not. Tasks only add to the open count of the sign.
    const plan = planZones({ runs, routines, sticky: [...zones.values()].map((z) => z.name), max: MAX_ZONES });
    state.hiddenZones = plan.hidden;
    const info = new Map(plan.zones.map((z) => [z.key, { key: z.key, name: z.name, working: 0, open: 0, people: [] }]));
    for (const task of tasks) {
      const z = info.get(String(task.project || 'workspace').toLowerCase());
      if (z && task.status !== 'done') z.open += 1;
    }
    const routineProject = new Map(routines.map((r) => [r.name, r.project]));
    for (const p of selectPeople(runs)) {
      const z = info.get(zoneNameOf(p.run, routineProject).toLowerCase());
      if (!z) continue;
      z.people.push(p);
      if (p.state === 'working') z.working += 1;
    }
    const kept = [...info.values()];
    const keptKeys = new Set(kept.map((z) => z.key));
    for (const zone of [...zones.values()]) if (!keptKeys.has(zone.key)) removeZone(zone);
    for (const z of kept) if (!zones.has(z.key)) zones.set(z.key, makeZone(z.key, z.name));

    // Desks: everybody drawn has their own, kept between updates; the zone grows with its people.
    const shown = new Map(); // run id -> {p, zone}
    for (const z of kept) {
      const zone = zones.get(z.key);
      const seated = z.people.slice(0, MAX_DESKS);
      const { seats, count } = assignSeats(zone.seats, seated.map((p) => p.run.id));
      zone.seats = seats;
      sizeZone(zone, Math.max(count, zone.desks.length)); // a zone never shrinks: nothing moves when somebody leaves
      for (const p of seated) shown.set(p.run.id, { p, zone });
      zone.sign.setSign(z.name, z.working, z.open);
    }
    for (const [id, person] of [...people]) {
      const target = shown.get(id);
      if (!target || person.zoneKey !== target.zone.key || person.desk !== target.zone.desks[target.zone.seats.get(id)]) removePerson(id);
    }
    for (const [id, { p, zone }] of shown) {
      let person = people.get(id);
      if (!person) {
        const desk = zone.desks[zone.seats.get(id)];
        if (!desk) continue;
        person = makePerson(p);
        person.zoneKey = zone.key;
        person.desk = desk;
        desk.runId = id;
        desk.group.add(person.group);
        people.set(id, person);
      }
      updatePerson(person, p, zone, now);
    }

    // Layout: zones in rows, the room grows to fit them.
    const placed = layoutZones(kept.map((z) => ({ key: z.key, width: ZONE_W, depth: zones.get(z.key).depth })), { startZ: ZONES_START_Z });
    for (const z of kept) {
      const zone = zones.get(z.key);
      const at = placed.positions.get(z.key);
      zone.group.position.set(at.x, 0, at.z);
    }
    const size = roomSize(placed);
    layoutRoom(size.w, size.d);
    updateFrames(kept, placed);

    updatePostits(tasks);
    updateCalendar(routines);
    applyCeos();
    updateHud();
  }

  /** The boxes the camera can frame: the zones with people (or all zones), and the whole room. */
  function updateFrames(kept, placed) {
    const boxOf = (list) => {
      const box = { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity, height: 3.4 };
      for (const z of list) {
        const zone = zones.get(z.key);
        const { x, z: zz } = placed.positions.get(z.key);
        box.minX = Math.min(box.minX, x - ZONE_W / 2);
        box.maxX = Math.max(box.maxX, x + ZONE_W / 2);
        box.minZ = Math.min(box.minZ, zz);
        box.maxZ = Math.max(box.maxZ, zz + zone.depth);
      }
      return Number.isFinite(box.minX) ? box : null;
    };
    const busy = kept.filter((z) => z.people.length);
    frames.busy = busy.length ? boxOf(busy) : null;
    // The whole room: floor and the three walls (8 high, 0.4 thick); the executive office is inside it.
    frames.all = wholeBox(room, { wallH: WALL_H });
    // At load: the zones with people, or the whole room if nobody works. Later, only while nobody has
    // moved the camera and what it shows (the view or its box) changes.
    const view = frames.busy ? initialView(busy.length) : 'all';
    const key = `${view}${JSON.stringify(frames[view])}`;
    if (key !== framedKey && (!framedKey || !userMoved)) {
      frameCamera(view, !framedKey);
      framedKey = key;
    }
  }

  // ---- HUD ---------------------------------------------------------------------------------
  const timeSpans = new Map(); // run id -> span with the elapsed time in the "working now" list

  function updateHud() {
    const working = [...people.values()].filter((person) => person.state === 'working')
      .sort((a, b) => parseTime(a.run.started_at) - parseTime(b.run.started_at));
    const open = state.tasks.filter((t) => t.status !== 'done').length;
    const running = state.runs.filter((r) => r.status === 'running' && !r.dry_run).length;
    const legend = Object.entries(STATUS_COLORS).filter(([s]) => s !== 'skipped').map(([status, color]) => {
      const dot = el('span', { class: 'dot', 'aria-hidden': 'true' });
      dot.style.background = color;
      return el('span', {}, dot, STATUS_TEXT[status]);
    });
    hudStatus.replaceChildren(...presentChildren([
      el('div', { text: `${running} working · ${open} open task${open === 1 ? '' : 's'} · ${state.routines.length} routine${state.routines.length === 1 ? '' : 's'}` }),
      state.hiddenZones ? el('div', { text: `${state.hiddenZones} more project(s) not shown` }) : null,
      state.tasksError ? el('div', { text: `Tasks: ${state.tasksError}` }) : null,
      el('div', { text: state.error ? `Update failed: ${state.error}` : `Updated ${state.updated ? state.updated.toLocaleTimeString() : '…'}` }),
      el('div', { class: 'legend' }, legend),
      el('div', { class: 'hint', text: 'Drag to orbit, scroll to zoom, hover a person for details. Click people, post-its, whiteboard, calendar, cabinet, rack or bookshelf.' }),
    ]));
    hudCeos.hidden = !ceoList.length;
    hudCeos.replaceChildren(...presentChildren([
      ...ceoList.map((c) => {
        const dot = el('span', { class: 'dot', 'aria-hidden': 'true' });
        dot.style.background = c.state === 'busy' ? '#f59e0b' : '#9ca3af';
        return el('button', {
          type: 'button',
          class: 'who ceo',
          onclick: () => focusCeo(c.session),
          onmouseenter: () => setHighlight(c.session),
          onmouseleave: () => setHighlight(null),
          onfocus: () => setHighlight(c.session),
          onblur: () => setHighlight(null),
        }, dot, el('span', { text: ceoHudLine(c) }));
      }),
      ceoHidden ? el('div', { class: 'muted', text: `+${ceoHidden} more session(s) not drawn` }) : null,
    ]));
    timeSpans.clear();
    const now = Date.now();
    hudWorking.replaceChildren(...presentChildren(working.length
      ? working.map((person) => {
        const dot = el('span', { class: 'dot', 'aria-hidden': 'true' });
        dot.style.background = STATUS_COLORS.running;
        const time = el('span', { class: 'time', text: formatElapsed(now - parseTime(person.run.started_at)) });
        timeSpans.set(person.id, time);
        return el('button', { type: 'button', class: 'who', onclick: () => focusPerson(person.id) },
          dot, el('span', { text: `${person.p.label} · ${person.run.repo || person.zoneName}` }), time);
      })
      : [el('div', { class: 'muted', text: 'Nobody is working.' })]));
  }

  /** Once a second: elapsed times in the bubbles and in the list. */
  function tick() {
    if (document.hidden) return;
    const now = Date.now();
    for (const person of people.values()) refreshPersonText(person, now);
    for (const [id, span] of timeSpans) {
      const person = people.get(id);
      if (person) span.textContent = formatElapsed(now - parseTime(person.run.started_at));
    }
  }
  const tickTimer = setInterval(() => {
    tick();
    measureBlockers();
  }, 1000);
  cleanups.push(() => clearInterval(tickTimer));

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
      const [tasks, runs, routines, presence] = await Promise.all([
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
        api('GET', '/presence').catch((err) => {
          if (err instanceof Unauthorized) throw err;
          return []; // the office works without CEOs
        }),
      ]);
      if (stopped) return;
      Object.assign(state, { tasks, runs, routines, presence, updated: new Date(), error: null });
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

  // ---- Picking and hover ---------------------------------------------------------------------
  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  let downAt = null;

  function pickAt(event) {
    const rect = renderer.domElement.getBoundingClientRect();
    pointer.set(((event.clientX - rect.left) / rect.width) * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1);
    raycaster.setFromCamera(pointer, camera);
    for (const hit of raycaster.intersectObjects(scene.children, true)) {
      let hidden = false;
      let pick = null;
      for (let obj = hit.object; obj; obj = obj.parent) {
        if (!obj.visible) hidden = true;
        if (!pick && obj.userData.pick) pick = obj.userData.pick;
      }
      if (!hidden && pick) return pick;
    }
    return null;
  }

  function showTip(person, event) {
    const { run } = person;
    const started = parseTime(run.started_at);
    tip.replaceChildren(...presentChildren([
      el('div', { class: 'tip-title', text: `${person.p.label} (${run.kind}) · ${run.repo || person.zoneName}` }),
      run.task ? el('div', { text: truncate(run.task, 240) }) : null,
      run.summary && person.state !== 'working' ? el('div', { text: truncate(run.summary, 160) }) : null,
      el('div', { class: 'tip-muted', text: `${STATUS_TEXT[run.status] ?? run.status}${Number.isNaN(started) ? '' : ` · started ${new Date(started).toLocaleTimeString()}`}` }),
      run.tool ? el('div', { class: 'tip-muted', text: `${run.tool}:${run.model}` }) : null,
    ]));
    tip.hidden = false;
    const rect = root.getBoundingClientRect();
    const x = Math.min(event.clientX - rect.left + 16, rect.width - tip.offsetWidth - 8);
    const y = Math.min(event.clientY - rect.top + 16, rect.height - tip.offsetHeight - 8);
    tip.style.left = `${Math.max(8, x)}px`;
    tip.style.top = `${Math.max(8, y)}px`;
  }

  function showCeoTip(f, event) {
    const entry = ceoPresence.get(f.c.session);
    const agents = (entry?.agents ?? []).slice(0, 5);
    tip.replaceChildren(...presentChildren([
      el('div', { class: 'tip-title', text: `CEO · ${f.c.label}` }),
      el('div', { text: `${f.c.state === 'busy' ? 'busy' : 'idle'} · ${f.c.text}` }),
      ...agents.map((run) => el('div', { class: 'tip-muted', text: `${run.name}${run.repo ? `@${run.repo}` : ''}` })),
      (entry?.agents?.length ?? 0) > agents.length ? el('div', { class: 'tip-muted', text: `+${entry.agents.length - agents.length} more` }) : null,
      f.c.cwd ? el('div', { class: 'tip-muted', text: f.c.cwd }) : null,
      el('div', { class: 'tip-muted', text: 'Click for its agents and events.' }),
    ]));
    tip.hidden = false;
    const rect = root.getBoundingClientRect();
    const x = Math.min(event.clientX - rect.left + 16, rect.width - tip.offsetWidth - 8);
    const y = Math.min(event.clientY - rect.top + 16, rect.height - tip.offsetHeight - 8);
    tip.style.left = `${Math.max(8, x)}px`;
    tip.style.top = `${Math.max(8, y)}px`;
  }

  const onPointerDown = (event) => {
    downAt = [event.clientX, event.clientY];
    userMoved = true;
    fly = null;
  };
  const onPointerUp = (event) => {
    if (!downAt || Math.hypot(event.clientX - downAt[0], event.clientY - downAt[1]) > 6) return;
    downAt = null;
    const pick = pickAt(event);
    if (pick) ui.open(pick.type, ...(pick.id === undefined ? [] : [pick.id]));
  };
  const onWheel = () => {
    userMoved = true;
    fly = null;
  };
  let hoverFrame = 0;
  const onPointerMove = (event) => {
    if (event.buttons) {
      tip.hidden = true;
      return;
    }
    if (hoverFrame) return;
    hoverFrame = requestAnimationFrame(() => {
      hoverFrame = 0;
      const pick = pickAt(event);
      renderer.domElement.style.cursor = pick ? 'pointer' : 'grab';
      const person = pick?.type === 'run' ? people.get(pick.id) : null;
      const ceo = pick?.type === 'ceo' ? ceos.get(pick.id) : null;
      if (person) showTip(person, event);
      else if (ceo) showCeoTip(ceo, event);
      else tip.hidden = true;
      const marked = ceo ? ceo.c.session : null;
      if (marked !== highlighted) setHighlight(marked);
    });
  };
  const onPointerLeave = () => {
    tip.hidden = true;
    setHighlight(null);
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
  renderer.domElement.addEventListener('pointerleave', onPointerLeave);
  renderer.domElement.addEventListener('wheel', onWheel, { passive: true });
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
    measureBlockers();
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
    const dt = Math.min(timer.getDelta(), 0.1);
    const t = timer.elapsedTime;
    const now = new Date();
    const minutes = now.getMinutes() + now.getSeconds() / 60;
    minutePivot.rotation.z = -(minutes / 60) * Math.PI * 2;
    hourPivot.rotation.z = -(((now.getHours() % 12) + minutes / 60) / 12) * Math.PI * 2;
    if (fly) {
      const k = Math.min(1, (performance.now() - fly.start) / fly.duration);
      const e = 1 - (1 - k) ** 3;
      camera.position.lerpVectors(fly.p0, fly.p1, e);
      controls.target.lerpVectors(fly.t0, fly.t1, e);
      if (k >= 1) fly = null;
    }
    if (!reducedMotion) {
      for (const person of people.values()) {
        const ph = person.phase;
        {
          // Typing: forearms tap, the head follows the screen, the body breathes.
          person.arms[0].shoulder.rotation.x = 0.5 + Math.sin(t * 9 + ph) * 0.04;
          person.arms[1].shoulder.rotation.x = 0.5 + Math.sin(t * 9 + ph + 2) * 0.04;
          person.arms[0].elbow.rotation.x = 1.0 + Math.sin(t * 17 + ph) * 0.14;
          person.arms[1].elbow.rotation.x = 1.0 + Math.sin(t * 15 + ph + 1) * 0.14;
          person.headPivot.rotation.x = 0.12 + Math.sin(t * 1.3 + ph) * 0.05;
          person.headPivot.rotation.y = Math.sin(t * 0.7 + ph) * 0.12;
          person.body.rotation.x = 0.08 + Math.sin(t * 2 + ph) * 0.015;
        }
      }
      for (const f of ceos.values()) {
        const ph = f.phase;
        if (f.c.state === 'busy') {
          // Typing, and looking out over the office from time to time.
          f.arms[0].shoulder.rotation.x = 0.5 + Math.sin(t * 9 + ph) * 0.04;
          f.arms[1].shoulder.rotation.x = 0.5 + Math.sin(t * 9 + ph + 2) * 0.04;
          f.arms[0].elbow.rotation.x = 1.0 + Math.sin(t * 17 + ph) * 0.14;
          f.arms[1].elbow.rotation.x = 1.0 + Math.sin(t * 15 + ph + 1) * 0.14;
          f.headPivot.rotation.x = 0.04 + Math.sin(t * 1.1 + ph) * 0.04;
          f.headPivot.rotation.y = Math.sin(t * 0.45 + ph) * 0.5;
          f.body.rotation.x = 0.05 + Math.sin(t * 2 + ph) * 0.015;
        } else {
          // Standing by the window: breathing, a slow look around.
          f.headPivot.rotation.y = Math.sin(t * 0.3 + ph) * 0.3;
          f.body.rotation.x = Math.sin(t * 1.2 + ph) * 0.012;
        }
      }
      mat.halo.opacity = 0.5 + Math.sin(t * 5) * 0.25;
      for (const texture of codeTextures) texture.offset.y -= dt * 0.06;
      rackLights.forEach((light, i) => { light.visible = Math.sin(t * (2 + i * 0.7) + i) > -0.6; });
    }
    controls.update();
    updateLabels();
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
