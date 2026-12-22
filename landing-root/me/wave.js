/* Живая волна на первом экране: поле столбиков на кобальтовой плите, под ней ещё три слоя.
   Без WebGL2 и при отключённых анимациях остаётся картинка assembly.webp.
   three.js собран только из нужных классов (three@0.188, см. assets/three.entry.js). */
import * as T from './assets/three.js';

const SIDE = 3, FOV = 24, DIST = 20, VIEW = 2 * DIST * Math.tan(FOV * Math.PI / 360);
const smooth = (a, b, v) => { const t = Math.min(1, Math.max(0, (v - a) / (b - a))); return t * t * (3 - 2 * t); };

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

/* Студийный свет: комната с яркими софтбоксами, её отражает металл */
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

export function start({ box, onReady, onFail }) {
  const lite = matchMedia('(pointer: coarse), (max-width: 760px)').matches;
  const canvas = document.createElement('canvas');
  const renderer = new T.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'high-performance' });
  renderer.toneMapping = T.NeutralToneMapping;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = T.PCFShadowMap;

  const scene = new T.Scene();
  scene.environment = studio(renderer);
  const camera = new T.PerspectiveCamera(FOV, 1, 1, 60);
  camera.position.z = DIST;
  const key = new T.DirectionalLight('#fff', 2.9);
  key.position.set(-4, 9, 7);
  key.castShadow = true;
  key.shadow.mapSize.setScalar(lite ? 1024 : 2048);
  Object.assign(key.shadow.camera, { left: -4, right: 4, top: 4, bottom: -4, near: 1, far: 26 });
  key.shadow.radius = 5;
  key.shadow.bias = -.0006;
  key.shadow.normalBias = .03;
  scene.add(key);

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
  const black = metal('#3b3f49', .6, { roughnessMap: grain }), matte = metal('#33363f', .4);
  const steel = metal('#cfd6e2', .52, { roughnessMap: grain });
  const blue = new T.MeshPhysicalMaterial({
    color: '#0a2fd0', roughness: .4, clearcoat: .5, clearcoatRoughness: .2, envMapIntensity: .3, emissive: '#0a3cff', emissiveIntensity: .22
  });

  const tilt = new T.Group(), spin = new T.Group();
  scene.add(tilt);
  tilt.add(spin);
  const place = mesh => { mesh.castShadow = mesh.receiveShadow = true; spin.add(mesh); return mesh; };
  const solid = (geometry, material, y) => { place(new T.Mesh(geometry, material)).position.y = y; };
  const instances = (geometry, material, n) => {
    const m = place(new T.InstancedMesh(geometry, material, n));
    m.frustumCulled = false;
    return m;
  };
  const dummy = new T.Object3D();
  const put = (mesh, i, x, y, z, height = 1) => {
    dummy.position.set(x, y, z); dummy.scale.set(1, height, 1);
    dummy.updateMatrix(); mesh.setMatrixAt(i, dummy.matrix);
  };

  // Сверху вниз: волна на кобальте, радиатор, сталь, чёрное основание
  const TOP = .92;
  solid(plate(SIDE, SIDE, .3, .24), blue, TOP - .15);
  solid(plate(SIDE, SIDE, .12, .24), matte, -.1);
  const fins = instances(plate(.055, 2.84, .36, .015, .01), black, 21);
  for (let i = 0; i < 21; i++) put(fins, i, -1.38 + i * .138, .12, 0);
  solid(plate(SIDE, SIDE, .26, .24), steel, -.72);
  solid(plate(SIDE, SIDE, .34, .24), black, -1.42);

  const N = lite ? 13 : 16;
  const nodes = instances(plate(1.7 / N, 1.7 / N, 1, .035, .012), new T.MeshPhysicalMaterial({ color: '#fff', roughness: .34, clearcoat: .6 }), N * N);
  const low = new T.Color('#0a38e0'), high = new T.Color('#fff'), tint = new T.Color();
  function wave(time, power) {
    for (let k = 0; k < N * N; k++) {
      const x = ((k / N | 0) / (N - 1) - .5) * 2.52, z = (k % N / (N - 1) - .5) * 2.52;
      const v = smooth(-.7, 1.45, Math.sin(x * 2.1 + time * 1.5) * Math.cos(z * 1.7 - time * 1.1) + Math.sin((x + z) * 1.4 - time * .9) * .6);
      const h = .05 + v * .78 * power;
      put(nodes, k, x, TOP + h / 2, z, h);
      nodes.setColorAt(k, tint.copy(low).lerp(high, v * v * power));
    }
    nodes.instanceMatrix.needsUpdate = nodes.instanceColor.needsUpdate = true;
  }

  // Тень под стопкой
  const shade = new T.Mesh(new T.PlaneGeometry(6.4, 6.4), new T.MeshBasicMaterial({
    transparent: true, depthWrite: false, toneMapped: false,
    map: paint(256, 256, (c, w) => {
      const g = c.createRadialGradient(w / 2, w / 2, 0, w / 2, w / 2, w / 2);
      for (let i = 0; i <= 20; i++) g.addColorStop(i / 20, `rgba(30,38,60,${.5 * (Math.exp(-((i / 20) ** 2) * 5.5) - Math.exp(-5.5))})`);
      c.fillStyle = g; c.fillRect(0, 0, w, w);
    })
  }));
  shade.rotation.x = -Math.PI / 2;
  shade.position.y = -1.95;
  spin.add(shade);

  let ratio = Math.min(devicePixelRatio, lite ? 1.5 : 1.75), raf = 0, last = 0, born = 0, slow = 16, warm = 0, seen = true, dead = false;
  let px = 0, py = 0, sx = 0, sy = 0, turn = 0, speed = 0, grab = null;

  function size() {
    const w = box.clientWidth, h = box.clientHeight;
    if (!w || !h) return;
    renderer.setPixelRatio(ratio);
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    // Модель целиком помещается и по ширине, и по высоте
    camera.zoom = Math.min(VIEW / 5.8, VIEW * w / h / 4.75);
    camera.updateProjectionMatrix();
    wake();
  }

  function frame(now) {
    raf = 0;
    if (!seen || dead || document.hidden) return;
    raf = requestAnimationFrame(frame);
    const delta = now - last, dt = Math.min(.05, Math.max(.001, delta / 1000)), time = now / 1000;
    last = now;
    born ||= now;
    // Если видеокарта не успевает, снижаем плотность пикселей
    if (warm++ > 30) {
      slow += (delta - slow) * .05;
      if (slow > 27 && ratio > .8) { ratio = Math.max(.8, ratio * .8); slow = 16; warm = 0; size(); }
    }
    const ease = 1 - Math.exp(-dt * 4);
    sx += (px - sx) * ease;
    sy += (py - sy) * ease;
    if (grab === null) { turn += speed * dt; speed *= Math.exp(-dt * 1.6); }
    tilt.rotation.x = (31 + sy * 4) * Math.PI / 180;
    tilt.position.y = .06 + Math.sin(time * .8) * .04;
    spin.rotation.y = -Math.PI / 4 + sx * .2 + Math.sin(time * .35) * .06 + turn;
    wave(time, smooth(0, 1400, now - born));
    renderer.render(scene, camera);
    if (!canvas.isConnected) { box.append(canvas); onReady(); }
  }
  function wake() {
    if (!raf && !dead) raf = requestAnimationFrame(now => { last = now - 16; frame(now); });
  }

  addEventListener('pointermove', e => {
    px = e.clientX / innerWidth * 2 - 1;
    py = e.clientY / innerHeight * 2 - 1;
    if (grab === null) return;
    const d = (e.clientX - grab) / 150;
    grab = e.clientX;
    turn += d;
    speed = Math.min(7, Math.max(-7, d * 45));
  }, { passive: true });
  box.addEventListener('pointerdown', e => {
    if (e.button) return;
    grab = e.clientX; speed = 0;
    box.classList.add('grab');
  });
  for (const type of ['pointerup', 'pointercancel', 'blur']) addEventListener(type, () => {
    grab = null;
    box.classList.remove('grab');
  });
  document.addEventListener('visibilitychange', wake);
  new IntersectionObserver(([entry]) => { seen = entry.isIntersecting; if (seen) wake(); }).observe(box);
  canvas.addEventListener('webglcontextlost', () => { dead = true; canvas.remove(); onFail(); });
  new ResizeObserver(size).observe(box);
}
