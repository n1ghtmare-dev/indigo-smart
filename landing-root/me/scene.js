/* Стопка слоёв на первом экране и в разборе. Скролл ведёт её по остановкам STOPS:
   собрана → раскрыта → по очереди каждый слой → кобальтовый слой заливает экран.
   three.js собран только из нужных классов (three@0.188, см. assets/three.entry.js). */
import * as T from './assets/three.js';

const PAPER = '#eef0f3', COBALT = '#144dff';
const SIDE = 3, FOV = 24, DIST = 20;
const VIEW = 2 * DIST * Math.tan(FOV * Math.PI / 360);
const LID = 0, UI = 1, SERVER = 2, AI = 3, DATA = 4, BASE = 5;
const THICK = [.2, .2, .46, .3, .26, .34];
const DEG = Math.PI / 180;

// x, y: сдвиг стопки в долях экрана; az, el: поворот и наклон; gap: зазор между слоями
const STOPS = [
  { x: 0, y: .095, s: 1.12, az: 45, el: 27, gap: .2 },
  { x: .235, y: 0, s: .82, az: 62, el: 21, gap: .86 },
  { x: .235, y: -.05, s: 1.24, az: 38, el: 38, gap: .5, focus: UI },
  { x: .235, y: -.03, s: 1.24, az: 58, el: 34, gap: .5, focus: SERVER },
  { x: .235, y: -.05, s: 1.24, az: 40, el: 40, gap: .5, focus: AI },
  { x: .235, y: -.04, s: 1.24, az: 56, el: 36, gap: .5, focus: DATA },
  { x: .2, y: .02, s: 1.04, az: 42, el: 40, gap: .5, focus: BASE },
  { x: 0, y: 0, s: 0, az: 90, el: 90, gap: 7, focus: AI, flood: 1 }
];
const FINALE = { x: .24, y: .04, s: 1.02, az: 52, el: 26, gap: .2 };

const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const mix = (a, b, t) => a + (b - a) * t;
const smooth = (a, b, v) => { const t = clamp((v - a) / (b - a)); return t * t * (3 - 2 * t); };
const outBack = t => 1 + 2.2 * (t - 1) ** 3 + 1.2 * (t - 1) ** 2;

function plate(w, d, h, r, bevel = .035) {
  const a = w / 2 - bevel, b = d / 2 - bevel, s = new T.Shape();
  s.moveTo(-a + r, -b);
  s.lineTo(a - r, -b); s.quadraticCurveTo(a, -b, a, -b + r);
  s.lineTo(a, b - r); s.quadraticCurveTo(a, b, a - r, b);
  s.lineTo(-a + r, b); s.quadraticCurveTo(-a, b, -a, b - r);
  s.lineTo(-a, -b + r); s.quadraticCurveTo(-a, -b, -a + r, -b);
  const g = new T.ExtrudeGeometry(s, {
    depth: h - bevel * 2, bevelEnabled: true, bevelSize: bevel, bevelThickness: bevel, bevelSegments: 4, curveSegments: 10
  });
  g.rotateX(-Math.PI / 2);
  g.translate(0, bevel - h / 2, 0);
  return g;
}

function paint(w, h, draw, srgb = true) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  draw(c.getContext('2d'), w, h);
  const t = new T.CanvasTexture(c);
  if (srgb) t.colorSpace = T.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}

/* Студийный свет: комната с яркими софтбоксами, её отражают металл и стекло */
function studio(renderer) {
  const room = new T.Scene();
  const box = new T.BoxGeometry(1, 1, 1);
  const add = (color, power, position, size) => {
    const material = new T.MeshBasicMaterial({ color: new T.Color(color).multiplyScalar(power) });
    const mesh = new T.Mesh(box, material);
    if (position) { mesh.position.set(...position); mesh.lookAt(0, 0, 0); } else material.side = T.BackSide;
    mesh.scale.set(...size);
    room.add(mesh);
  };
  add('#c3cad6', .95, null, [30, 30, 30]);
  add('#ffffff', 11, [-7, 10, 3], [9, 3, .1]);
  add('#ffffff', 7, [5, 11, -6], [5, 5, .1]);
  add('#ffffff', 5, [9, 5, 6], [2, 9, .1]);
  add('#dfe7ff', 6, [0, 7, -11], [14, 1.4, .1]);
  add('#ffffff', 3, [-12, 0, 2], [2, 8, .1]);
  add('#0b0d12', 1, [4, -3, 13], [12, 5, .1]);
  const pmrem = new T.PMREMGenerator(renderer);
  const map = pmrem.fromScene(room, .025).texture;
  pmrem.dispose();
  return map;
}

export function start({ canvas, stops, name, finale, slots, compact, lite, onReady, onFail }) {
  const renderer = new T.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
  renderer.toneMapping = T.NeutralToneMapping;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = T.PCFShadowMap;
  renderer.setClearColor(PAPER);
  renderer.transmissionResolutionScale = lite ? .6 : 1;

  const scene = new T.Scene();
  scene.environment = studio(renderer);
  const camera = new T.PerspectiveCamera(FOV, 1, 1, 60);
  camera.position.z = DIST;
  const key = new T.DirectionalLight('#fff', 2.9);
  key.position.set(-4, 9, 7);
  key.castShadow = true;
  key.shadow.mapSize.setScalar(lite ? 1024 : 2048);
  Object.assign(key.shadow.camera, { left: -6, right: 6, top: 7, bottom: -7, near: 1, far: 26 });
  key.shadow.radius = 5;
  key.shadow.bias = -.0006;
  key.shadow.normalBias = .03;
  scene.add(key);

  /* ---------- Материалы ---------- */
  const grain = paint(512, 512, (c, w, h) => {
    c.fillStyle = '#888'; c.fillRect(0, 0, w, h);
    for (let i = 0; i < 2600; i++) {
      const v = Math.random() * 255 | 0;
      c.fillStyle = `rgba(${v},${v},${v},.16)`;
      c.fillRect(Math.random() * w - 120, Math.random() * h | 0, 90 + Math.random() * 380, 1);
    }
  }, false);
  grain.wrapS = grain.wrapT = T.RepeatWrapping;
  grain.repeat.set(.4, .7);
  const metal = (color, roughness, extra) => new T.MeshPhysicalMaterial({ color, metalness: 1, roughness, ...extra });
  const black = metal('#3b3f49', .6, { roughnessMap: grain });
  const matte = metal('#33363f', .4);
  const steel = metal('#cfd6e2', .52, { roughnessMap: grain });
  const chrome = metal('#c9d0dc', .2);
  const white = new T.MeshPhysicalMaterial({ color: '#ffffff', roughness: .38, clearcoat: .5, clearcoatRoughness: .3 });
  const blue = new T.MeshPhysicalMaterial({ color: '#0a2fd0', roughness: .4, clearcoat: .5, clearcoatRoughness: .2, envMapIntensity: .3, emissive: '#0a3cff', emissiveIntensity: .22 });
  const glow = new T.MeshBasicMaterial({ color: new T.Color('#4f7dff').multiplyScalar(1.5), toneMapped: false });
  const glass = lite
    ? new T.MeshPhysicalMaterial({ color: '#dbe6ff', roughness: .06, transparent: true, opacity: .42, clearcoat: 1 })
    : new T.MeshPhysicalMaterial({ color: '#fff', roughness: .03, transmission: 1, thickness: .9, ior: 1.46, attenuationColor: '#9dbcff', attenuationDistance: 3.4, envMapIntensity: 1.25 });

  /* ---------- Слои ---------- */
  const shift = new T.Group(), tilt = new T.Group(), spin = new T.Group();
  scene.add(shift); shift.add(tilt); tilt.add(spin);
  const layers = THICK.map(() => { const g = new T.Group(); spin.add(g); return g; });
  const solid = (geometry, material, parent, cast = true) => {
    const m = new T.Mesh(geometry, material);
    m.castShadow = cast; m.receiveShadow = true;
    parent.add(m);
    return m;
  };
  const dummy = new T.Object3D();
  const instances = (geometry, material, n, parent) => {
    const m = new T.InstancedMesh(geometry, material, n);
    m.castShadow = m.receiveShadow = true;
    m.frustumCulled = false;
    parent.add(m);
    return m;
  };
  const put = (mesh, i, x, y, z, sx = 1, sy = 1, sz = 1) => {
    dummy.position.set(x, y, z); dummy.scale.set(sx, sy, sz);
    dummy.updateMatrix(); mesh.setMatrixAt(i, dummy.matrix);
  };

  // Крышка с монограммой
  solid(plate(SIDE, SIDE, THICK[LID], .24), black, layers[LID]);
  const mark = paint(660, 320, c => {
    c.scale(10, 10);
    c.fillStyle = '#e9edf3';
    c.fill(new Path2D('M16 0a16 16 0 1 1 0 32 16 16 0 1 1 0-32m0 7.3a8.7 8.7 0 1 0 0 17.4 8.7 8.7 0 1 0 0-17.4'), 'evenodd');
    c.fill(new Path2D('M33 1h13c11 0 13 10 7 14 8 4 5 16-6 16H33zm7 6.4v5.5h6c4.3 0 4.3-5.5 0-5.5zm0 11.4v5.8h7c4.2 0 4.2-5.8 0-5.8z'), 'evenodd');
    c.fillStyle = '#2f63ff'; c.fillRect(59, 24, 7, 7);
  });
  const logo = new T.Mesh(new T.PlaneGeometry(1.32, .64), new T.MeshStandardMaterial({ map: mark, transparent: true, roughness: .3, metalness: .35 }));
  logo.rotation.x = -Math.PI / 2;
  logo.position.y = THICK[LID] / 2 + .004;
  layers[LID].add(logo);

  // Интерфейс: стекло, над ним поднимаются панели экрана
  solid(plate(SIDE, SIDE, THICK[UI], .24, .05), glass, layers[UI], false);
  const screen = [];
  const piece = (w, d, h, r, x, z, rise, material) => {
    const m = solid(plate(w, d, h, r, h * .2), material, layers[UI]);
    m.position.set(x, 0, z);
    m.userData.rise = rise;
    screen.push(m);
  };
  piece(2.5, .26, .07, .08, 0, -1.1, .2, matte);
  piece(.62, 1.98, .07, .08, -.94, .12, .16, white);
  piece(1.74, .84, .07, .08, .38, -.45, .34, white);
  piece(.8, .98, .07, .08, -.09, .62, .52, white);
  piece(.8, .62, .07, .08, .85, .44, .24, white);
  piece(.8, .26, .07, .08, .85, .98, .68, blue);
  [.36, .28, .36, .24].forEach((w, i) => piece(w, .07, .02, .02, -.94, -.66 + i * .22, .205, steel));
  [.3, .5, .38, .64, .46, .58].forEach((d, i) => piece(.15, d, .03, .03, -.27 + i * .26, -.13 - d / 2, .39, i === 3 ? blue : steel));

  // Сервер: радиатор, между рёбрами бегут запросы
  solid(plate(SIDE, SIDE, .12, .24), matte, layers[SERVER]).position.y = .06 - THICK[SERVER] / 2;
  const FINS = 21, step = 2.76 / (FINS - 1), CALLS = 16;
  const fins = instances(plate(.055, 2.84, .36, .015, .01), black, FINS, layers[SERVER]);
  for (let i = 0; i < FINS; i++) put(fins, i, -1.38 + i * step, .04, 0);
  const calls = instances(plate(.06, .34, .06, .015, .01), glow, CALLS, layers[SERVER]);
  calls.castShadow = false;
  const lanes = Array.from({ length: CALLS }, (_, i) => ({ x: -1.38 + (i * 7 % (FINS - 1) + .5) * step, speed: .5 + (i * 37 % 10) / 11, from: i * .618 % 1 }));

  // ИИ: кобальтовая плита с полем «нейронов»
  solid(plate(SIDE, SIDE, THICK[AI], .24), blue, layers[AI]);
  const N = lite ? 11 : 15;
  const nodes = instances(plate(1.6 / N, 1.6 / N, 1, .03, .012), new T.MeshPhysicalMaterial({ color: '#fff', roughness: .34, clearcoat: .6 }), N * N, layers[AI]);
  const low = new T.Color('#0a38e0'), high = new T.Color('#ffffff'), tint = new T.Color();

  // Данные: стальная плита с дисками
  solid(plate(SIDE, SIDE, THICK[DATA], .24), steel, layers[DATA]);
  const discs = instances(new T.CylinderGeometry(.37, .37, .13, lite ? 28 : 48), chrome, 27, layers[DATA]);

  // Основание: провода к внешним системам
  solid(plate(SIDE, SIDE, THICK[BASE], .24), black, layers[BASE]);
  const cables = [
    ['1С', [[1.45, 0, -.8], [1.9, 0, -.8], [1.95, 0, -1.2], [2.4, 0, -1.2]], [2.65, -1.2]],
    ['Терминал', [[1.45, 0, .5], [2.2, 0, .5], [2.1, 0, .9], [2.6, 0, .9]], [3, .9]],
    ['Касса', [[.7, 0, 1.45], [.7, 0, 2.2], [1.3, 0, 2], [1.3, 0, 2.5]], [1.3, 2.75]],
    ['Принтер', [[-.7, 0, 1.45], [-.7, 0, 2.1], [-.9, 0, 2], [-.9, 0, 2.4]], [-.9, 2.65]]
  ].map(([label, points, end]) => {
    const curve = new T.CatmullRomCurve3(points.map(v => new T.Vector3(...v)), false, 'catmullrom', .35);
    const tube = solid(new T.TubeGeometry(curve, 48, .045, 10), matte, layers[BASE]);
    const pulse = new T.Mesh(new T.SphereGeometry(.075, 16, 12), glow);
    layers[BASE].add(pulse);
    const tile = new T.Group();
    tile.position.set(end[0], 0, end[1]);
    layers[BASE].add(tile);
    const w = .5 + label.length * .1;
    solid(plate(w, .56, .16, .1, .02), white, tile);
    const text = new T.Mesh(new T.PlaneGeometry(w, .56), new T.MeshBasicMaterial({
      transparent: true, map: paint(w * 400, 224, (c, cw, ch) => {
        c.fillStyle = '#101218'; c.font = '600 92px Onest, Arial, sans-serif';
        c.textAlign = 'center'; c.textBaseline = 'middle'; c.fillText(label, cw / 2, ch / 2 + 6);
      })
    }));
    text.rotation.x = -Math.PI / 2;
    text.position.y = .085;
    tile.add(text);
    return { curve, tube, pulse, tile, total: tube.geometry.index.count };
  });

  // Тень под стопкой
  const shade = new T.Mesh(new T.PlaneGeometry(7, 7), new T.MeshBasicMaterial({
    transparent: true, depthWrite: false, toneMapped: false,
    map: paint(256, 256, (c, w) => {
      const g = c.createRadialGradient(w / 2, w / 2, 0, w / 2, w / 2, w / 2);
      for (let i = 0; i <= 20; i++) g.addColorStop(i / 20, `rgba(30,38,60,${.5 * (Math.exp(-((i / 20) ** 2) * 5.5) - Math.exp(-5.5))})`);
      c.fillStyle = g; c.fillRect(0, 0, w, w);
    })
  }));
  shade.rotation.x = -Math.PI / 2;
  spin.add(shade);

  // Заливка в конце разбора: дальше экран продолжает кобальтовая секция ScanFlow
  const flood = new T.Mesh(new T.PlaneGeometry(40, 40), new T.MeshBasicMaterial({ color: COBALT, transparent: true, toneMapped: false, depthTest: false, depthWrite: false }));
  flood.position.z = 10;
  flood.renderOrder = 10;
  scene.add(flood);

  /* ---------- Имя за стопкой: рисуем точно поверх настоящего h1, чтобы стекло его преломляло ---------- */
  const TEXT_Z = -5, TEXT_VIEW = VIEW * (DIST - TEXT_Z) / DIST;
  const title = new T.Mesh(new T.PlaneGeometry(1, 1), new T.MeshBasicMaterial({ toneMapped: false }));
  title.position.z = TEXT_Z;
  scene.add(title);

  function drawTitle() {
    const box = name.getBoundingClientRect(), css = getComputedStyle(name);
    const k = Math.min(Math.max(1.5, devicePixelRatio), 4000 / box.width);
    const pad = box.height * .12, side = box.height * .06;
    title.material.map?.dispose();
    title.material.map = paint(Math.ceil((box.width + side * 2) * k), Math.ceil((box.height + pad * 2) * k), (c, w, h) => {
      c.fillStyle = PAPER; c.fillRect(0, 0, w, h);
      c.scale(k, k);
      c.fillStyle = '#101218';
      c.font = `${css.fontWeight} ${css.fontSize} ${css.fontFamily}`;
      const ascent = c.measureText('О').fontBoundingBoxAscent;
      const range = document.createRange(), walker = document.createTreeWalker(name, NodeFilter.SHOW_TEXT);
      for (let node; (node = walker.nextNode());) for (let i = 0; i < node.length; i++) {
        if (!node.data[i].trim()) continue;
        range.setStart(node, i); range.setEnd(node, i + 1);
        const r = range.getBoundingClientRect();
        c.fillText(node.data[i], r.left - box.left + side, r.top - box.top + pad + ascent);
      }
    });
    title.material.needsUpdate = true;
    title.userData = { w: box.width + side * 2, h: box.height + pad * 2, pad, side };
  }

  /* ---------- Состояние ---------- */
  let W = 0, H = 0, ratio = Math.min(devicePixelRatio, lite ? 1.5 : 1.75), narrow = false, heroSlot, finaleSlot;
  let centers = [], p = 0, mode = '', born = 0, last = 0, raf = 0, slow = 16, warm = 0, shown = false, dead = false;
  const pointer = { x: 0, y: 0, sx: 0, sy: 0 };
  const drag = { on: false, x: 0, v: 0, a: 0 };
  const cur = { ...STOPS[0], flood: 0 };
  const focus = new Float32Array(6), ys = new Float32Array(6);

  function measure() {
    W = canvas.clientWidth; H = canvas.clientHeight;
    narrow = compact.matches;
    // На узком экране стопка занимает свободное от текста место: [верх, низ] в пикселях
    const box = el => el.getBoundingClientRect(), up = H - box(finale).bottom;
    heroSlot = [72, box(slots.lead).top - box(stops[0]).top - 12];
    finaleSlot = [box(slots.ask).bottom + up + 8, box(slots.mail).top + up - 26];
    renderer.setPixelRatio(ratio);
    renderer.setSize(W, H, false);
    camera.aspect = W / H;
    camera.updateProjectionMatrix();
    centers = stops.map((el, i) => {
      const r = el.getBoundingClientRect();
      return i ? r.top + scrollY + r.height / 2 : H / 2;
    });
    drawTitle();
    wake();
  }

  function progress() {
    const y = scrollY + H / 2;
    let i = 0;
    while (i < centers.length - 2 && y > centers[i + 1]) i++;
    return clamp(i + (y - centers[i]) / (centers[i + 1] - centers[i]), 0, centers.length - 1);
  }

  const viewW = () => VIEW * W / H;
  const slotFit = ([top, bottom]) => Math.min(viewW() / 5.1, (bottom - top) / H * VIEW / 4.7);
  const slotLift = ([top, bottom]) => .5 - (top + bottom) / 2 / H;
  function sizeOf(stop) {
    if (!stop.s) return Math.max(VIEW, viewW()) * 1.25 / SIDE;
    if (!narrow) return stop.s * Math.min(1, viewW() / 12.8);
    if (stop === STOPS[0]) return slotFit(heroSlot);
    if (stop === FINALE) return slotFit(finaleSlot);
    return stop.s * Math.min(.8, viewW() / 4.9) * (stop.focus === BASE ? .66 : stop.focus ? .84 : 1);
  }

  // Положение между двумя остановками; возвращает долю «погружения» в кобальтовый слой
  function pose(q) {
    const i = Math.min(Math.floor(q), STOPS.length - 2), t = smooth(.16, .84, q - i);
    const a = STOPS[i], b = STOPS[i + 1];
    for (const k of ['x', 'y', 'az', 'el', 'gap']) cur[k] = mix(a[k], b[k], t);
    if (narrow) {
      cur.x = 0;
      cur.y = mix(i ? .22 : slotLift(heroSlot),b.flood ? 0 : .22, t);
      if (a.focus || b.focus) cur.gap = mix(a.focus ? .34 : a.gap, b.flood ? 7 : .34, t);
    }
    const sa = sizeOf(a), sb = sizeOf(b);
    cur.s = sa * (sb / sa) ** t;
    cur.flood = b.flood ? smooth(.62, .84, q - i) : 0;
    focus.fill(0);
    if (a.focus) focus[a.focus] += 1 - t;
    if (b.focus) focus[b.focus] += t;
    return b.flood ? t : 0;
  }

  function placeLayers(time, intro, falling, dive) {
    let y = 0, held = 0, aim = 0;
    for (let i = 5; i >= 0; i--) {
      ys[i] = y + THICK[i] / 2;
      y += THICK[i] + cur.gap + (i ? 2.7 * focus[i] + .5 * focus[i - 1] : 0);
      held += focus[i];
      aim += ys[i] * focus[i];
    }
    aim += (ys[0] + ys[5]) / 2 * (1 - held);
    layers.forEach((g, i) => {
      const t = clamp(intro * 2.1 - (5 - i) * .22);
      g.position.y = ys[i] - aim + (falling ? (1 - outBack(t)) * 5.5 : 0);
      g.visible = t > 0 || !falling;
    });
    shade.position.y = layers[BASE].position.y - THICK[BASE] / 2 - .5;
    shade.material.opacity = clamp(1 - held - dive) * intro;
    shade.visible = shade.material.opacity > .01;
  }

  // Содержимое слоёв появляется, когда слой в фокусе
  function animateLayers(time, dive) {
    const ui = focus[UI];
    for (const m of screen) {
      m.visible = ui > .02;
      m.position.y = THICK[UI] / 2 + .04 + m.userData.rise * outBack(clamp(ui * 1.15 - m.userData.rise * .2));
    }

    calls.visible = focus[SERVER] > .02;
    if (calls.visible) {
      lanes.forEach((lane, i) => {
        const z = ((time * lane.speed * .55 + lane.from) % 1) * 2.7 - 1.35;
        put(calls, i, lane.x, .25, z, 1, 1, Math.max(.001, focus[SERVER] * (1 - Math.abs(z / 1.36) ** 8)));
      });
      calls.instanceMatrix.needsUpdate = true;
    }

    const power = focus[AI] * (1 - smooth(.25, .75, dive));
    nodes.visible = power > .01;
    if (nodes.visible) {
      for (let k = 0; k < N * N; k++) {
        const x = ((k / N | 0) / (N - 1) - .5) * 2.52, z = (k % N / (N - 1) - .5) * 2.52;
        const wave = Math.sin(x * 2.1 + time * 1.5) * Math.cos(z * 1.7 - time * 1.1) + Math.sin((x + z) * 1.4 - time * .9) * .6;
        const v = smooth(-.7, 1.45, wave), h = (.05 + v * .72) * power;
        put(nodes, k, x, THICK[AI] / 2 + h / 2, z, 1, h, 1);
        nodes.setColorAt(k, tint.copy(low).lerp(high, v * v));
      }
      nodes.instanceMatrix.needsUpdate = true;
      nodes.instanceColor.needsUpdate = true;
    }

    discs.visible = focus[DATA] > .01;
    if (discs.visible) {
      for (let k = 0; k < 27; k++) {
        const c = k % 9, level = k / 9 | 0;
        const open = outBack(clamp(focus[DATA] * 1.5 - c * .05)), breath = .05 + .05 * Math.sin(time * 1.2 - c * .7);
        put(discs, k, (c % 3 - 1) * .92, THICK[DATA] / 2 - .06 + (.075 + level * (.15 + breath)) * open, ((c / 3 | 0) - 1) * .92);
      }
      discs.instanceMatrix.needsUpdate = true;
    }

    cables.forEach((c, i) => {
      const t = clamp(focus[BASE] * 1.5 - i * .1);
      c.tube.visible = c.tile.visible = focus[BASE] > .02;
      c.tube.geometry.setDrawRange(0, Math.floor(c.total * smooth(0, .8, t) / 60) * 60);
      c.tile.scale.setScalar(Math.max(.001, outBack(smooth(.6, 1, t))));
      c.tile.rotation.y = -spin.rotation.y;
      c.pulse.visible = t > .95;
      if (c.pulse.visible) c.curve.getPointAt((time * .45 + i * .27) % 1, c.pulse.position);
    });
  }

  // Если видеокарта не успевает, снижаем плотность пикселей
  function guard(delta) {
    if (warm++ < 30) return;
    slow = mix(slow, delta, .05);
    if (slow < 27 || ratio <= .8) return;
    ratio = Math.max(.8, ratio * .8);
    slow = 16; warm = 0;
    renderer.setPixelRatio(ratio);
    renderer.setSize(W, H, false);
  }

  function frame(now) {
    raf = 0;
    const end = finale.getBoundingClientRect();
    const next = stops.at(-1).getBoundingClientRect().bottom > 0 ? 'stage' : end.top < H ? 'finale' : '';
    if (next !== mode) {
      mode = next;
      canvas.style.visibility = mode ? 'visible' : 'hidden';
      p = progress();
    }
    if (!mode || dead) return;
    raf = requestAnimationFrame(frame);
    guard(now - last);
    const dt = clamp((now - last) / 1000, .001, .05), time = now / 1000;
    last = now;
    if (!born) born = now;

    const ease = 1 - Math.exp(-dt * 7), onStage = mode === 'stage';
    p += (progress() - p) * ease;
    pointer.sx += (pointer.x - pointer.sx) * ease * .6;
    pointer.sy += (pointer.y - pointer.sy) * ease * .6;
    if (!drag.on) { drag.a += drag.v * dt; drag.v *= Math.exp(-dt * 1.6); }

    let dive = 0;
    if (onStage) dive = pose(p);
    else {
      Object.assign(cur, FINALE, { s: sizeOf(FINALE), flood: 0, gap: mix(1.5, .2, smooth(0, .92, 1 - end.top / H)) });
      if (narrow) { cur.x = 0; cur.y = slotLift(finaleSlot); }
      focus.fill(0);
    }
    const calm = 1 - dive, free = onStage ? clamp(1 - p) : 1;
    if (!free) drag.a = drag.v = 0;
    shift.position.set(cur.x * viewW(), cur.y * VIEW + Math.sin(time * .8) * .05 * calm, 0);
    shift.scale.setScalar(cur.s);
    tilt.rotation.x = cur.el * DEG + pointer.sy * .09 * calm;
    spin.rotation.y = -cur.az * DEG + (pointer.sx * .22 + Math.sin(time * .35) * .06) * calm + drag.a * free;

    placeLayers(time, clamp((now - born) / 1700), onStage && p < 1, dive);
    animateLayers(time, dive);
    flood.material.opacity = cur.flood;
    flood.visible = cur.flood > 0;

    const r = name.getBoundingClientRect(), d = title.userData;
    title.visible = onStage && r.bottom + d.pad > 0;
    if (title.visible) {
      const k = TEXT_VIEW / H;
      title.scale.set(d.w * k, d.h * k, 1);
      title.position.x = (r.left - d.side + d.w / 2 - W / 2) * k;
      title.position.y = (H / 2 - (r.top - d.pad + d.h / 2)) * k;
    }
    renderer.render(scene, camera);
    if (!shown) { shown = true; onReady(); }
  }

  function wake() {
    if (raf || dead) return;
    raf = requestAnimationFrame(now => { last = now - 16; frame(now); });
  }

  /* ---------- События ---------- */
  addEventListener('scroll', wake, { passive: true });
  addEventListener('pointermove', e => {
    pointer.x = e.clientX / W * 2 - 1;
    pointer.y = e.clientY / H * 2 - 1;
    if (!drag.on) return;
    const dx = (e.clientX - drag.x) / 150;
    drag.x = e.clientX;
    drag.a += dx;
    drag.v = clamp(dx * 45, -7, 7);
  }, { passive: true });
  stops[0].addEventListener('pointerdown', e => {
    if (e.button || e.target.closest('a,button,p')) return;
    Object.assign(drag, { on: true, x: e.clientX, v: 0 });
    stops[0].classList.add('grab');
  });
  for (const type of ['pointerup', 'pointercancel', 'blur']) addEventListener(type, () => {
    drag.on = false;
    stops[0].classList.remove('grab');
  });
  canvas.addEventListener('webglcontextlost', e => {
    e.preventDefault();
    dead = true;
    cancelAnimationFrame(raf);
    onFail();
  });
  measure();
  const observer = new ResizeObserver(measure);
  observer.observe(canvas);
  observer.observe(document.body);
}
