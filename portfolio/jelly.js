// Портфолио: переливающаяся желешка выпрыгивает на экране загрузки, моргает,
// затем уплывает на своё место, и проявляется контент.
// Тело — сфера, каждый кадр деформируемая в мягкую пятилучевую звёздочку,
// материал — стекло с тонкоплёночным переливом (transmission + iridescence).
import * as THREE from 'three';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

const isSmall = Math.min(innerWidth, innerHeight) < 700;
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;

let renderer;
try {
  renderer = new THREE.WebGLRenderer({
    antialias: true, powerPreference: 'high-performance',
    preserveDrawingBuffer: new URLSearchParams(location.search).has('t'), // для скриншотов в отладке
  });
} catch (e) {
  // Без WebGL просто показываем контент.
  window.__loaderDone?.();
  document.body.classList.add('is-revealed');
  throw e;
}
renderer.setPixelRatio(Math.min(devicePixelRatio, isSmall ? 1.5 : 2));
renderer.setSize(innerWidth, innerHeight);
renderer.domElement.className = 'scene';
document.body.prepend(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(35, innerWidth / innerHeight, 0.1, 100);

const pmrem = new THREE.PMREMGenerator(renderer);
// Своё окружение для отражений: мягкое цветное «небо» без ламп-прямоугольников
// (у RoomEnvironment они дают квадратные блики на стекле).
{
  const envScene = new THREE.Scene();
  envScene.add(new THREE.Mesh(
    new THREE.SphereGeometry(10, 64, 32),
    new THREE.ShaderMaterial({
      side: THREE.BackSide,
      vertexShader: `varying vec3 vD; void main(){ vD = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: `
        varying vec3 vD;
        void main(){
          float y = vD.y;
          vec3 c = mix(vec3(0.02, 0.03, 0.18), vec3(0.25, 0.4, 1.2), smoothstep(-0.6, 0.9, y));
          c += vec3(1.4, 0.5, 1.2) * exp(-pow((vD.x + 0.7) * 2.2, 2.0) - pow((y - 0.1) * 2.5, 2.0));   // розовое окно слева
          c += vec3(0.3, 1.1, 1.6) * exp(-pow((vD.x - 0.75) * 2.2, 2.0) - pow((y - 0.05) * 2.5, 2.0)); // голубое справа
          c += vec3(2.2) * exp(-pow((vD.x + 0.25) * 3.0, 2.0) - pow((y - 0.85) * 4.0, 2.0) - pow((vD.z - 0.4) * 2.0, 2.0)); // мягкий верхний софт
          gl_FragColor = vec4(c, 1.0);
        }`,
    })
  ));
  scene.environment = pmrem.fromScene(envScene, 0.02).texture;
}

// ---------- Фон: глубокий синий с плывущими неоновыми пятнами ----------
// Он часть сцены (а не CSS), чтобы стекло желешки его преломляло.
const bg = new THREE.Mesh(
  new THREE.PlaneGeometry(2, 2),
  new THREE.ShaderMaterial({
    depthWrite: false,
    uniforms: { uTime: { value: 0 }, uAspect: { value: 1 }, uFade: { value: 0 } },
    vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.9999, 1.0); }`,
    fragmentShader: `
      varying vec2 vUv; uniform float uTime, uAspect, uFade;
      vec3 lin(vec3 c){ return pow(c, vec3(2.2)); }
      float blob(vec2 p, vec2 c, float r){ return exp(-dot(p-c, p-c) / (r*r)); }
      float hash(vec2 p){ return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
      void main(){
        vec2 p = (vUv - 0.5) * vec2(uAspect, 1.0);
        float t = uTime * 0.12;
        vec3 col = lin(vec3(0.016, 0.035, 0.18));
        col += lin(vec3(0.12, 0.24, 1.0)) * 0.55 * blob(p, vec2(0.55 + 0.08*sin(t*1.3), 0.32 + 0.05*cos(t)), 0.55);
        col += lin(vec3(0.55, 0.18, 1.0)) * 0.42 * blob(p, vec2(-0.6 + 0.07*cos(t*0.9), -0.35 + 0.06*sin(t*1.1)), 0.5);
        col += lin(vec3(0.0, 0.75, 1.0)) * 0.30 * blob(p, vec2(0.05*sin(t*0.7), 0.02), 0.42);
        col += lin(vec3(1.0, 0.35, 0.8)) * 0.18 * blob(p, vec2(-0.25 + 0.1*sin(t*0.6), 0.4), 0.35);
        col *= 1.0 - 0.55 * dot(p, p);                 // виньетка
        col += (hash(vUv * 1024.0 + uTime) - 0.5) / 255.0; // зерно против полос
        gl_FragColor = vec4(col * uFade, 1.0);
      }`,
  })
);
bg.frustumCulled = false;
bg.renderOrder = -1;
scene.add(bg);

// ---------- Свет ----------
const key = new THREE.DirectionalLight(0xffffff, 2.2);
key.position.set(-3, 4, 5);
scene.add(key);
// Цветные подсветки даёт окружение: точечные лампы оставляли на складках стекла
// россыпь мелких бликов, которые bloom раздувал в квадраты.

// ---------- Персонаж ----------
const jelly = new THREE.Group();
scene.add(jelly);

// Ореол позади тела — «светится».
const haloTex = (() => {
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const g = c.getContext('2d');
  const gr = g.createRadialGradient(128, 128, 0, 128, 128, 128);
  gr.addColorStop(0, 'rgba(160,190,255,1)');
  gr.addColorStop(0.35, 'rgba(120,110,255,0.45)');
  gr.addColorStop(1, 'rgba(60,40,255,0)');
  g.fillStyle = gr;
  g.fillRect(0, 0, 256, 256);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
})();
const halo = new THREE.Sprite(new THREE.SpriteMaterial({
  map: haloTex, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, opacity: 0,
}));
halo.position.z = -1.2;
scene.add(halo);

// Тело.
let bodyGeo = new THREE.IcosahedronGeometry(1, isSmall ? 30 : 46);
bodyGeo.deleteAttribute('normal');
bodyGeo.deleteAttribute('uv');
bodyGeo = mergeVertices(bodyGeo);
const posAttr = bodyGeo.getAttribute('position');
posAttr.setUsage(THREE.DynamicDrawUsage);
const dirs = Float32Array.from(posAttr.array); // единичные направления

const bodyMat = new THREE.MeshPhysicalMaterial({
  color: 0xc8d8ff,
  metalness: 0,
  roughness: 0.12,
  transmission: 1,
  thickness: 1.3,
  ior: 1.38,
  iridescence: 1,
  iridescenceIOR: 1.55,
  iridescenceThicknessRange: [180, 900],
  clearcoat: 1,
  clearcoatRoughness: 0.12,
  attenuationColor: new THREE.Color(0x9ab6ff),
  attenuationDistance: 2.2,
  envMapIntensity: 1.4,
});
const body = new THREE.Mesh(bodyGeo, bodyMat);
jelly.add(body);

// Перелив по краю: тонкая оболочка поверх стекла, аддитивная, цвет зависит
// от угла к зрителю — розовый, голубой и тёплый, медленно перетекают.
const sheenMat = new THREE.ShaderMaterial({
  transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
  uniforms: { uTime: { value: 0 }, uGlow: { value: 0 } },
  vertexShader: `
    varying vec3 vN; varying vec3 vV; varying vec3 vP;
    void main(){
      vec4 mv = modelViewMatrix * vec4(position, 1.0);
      vN = normalize(normalMatrix * normal); vV = normalize(-mv.xyz); vP = position;
      gl_Position = projectionMatrix * mv;
    }`,
  fragmentShader: `
    varying vec3 vN; varying vec3 vV; varying vec3 vP; uniform float uTime, uGlow;
    void main(){
      float f = 1.0 - clamp(dot(normalize(vN), normalize(vV)), 0.0, 1.0);
      float h = atan(vP.y, vP.x) / 6.2831 + vP.z * 0.3 + uTime * 0.05;
      vec3 c = 0.5 + 0.5 * cos(6.2831 * (h + vec3(0.0, 0.33, 0.67)));   // радуга
      c = mix(c, vec3(1.0, 0.45, 0.9), 0.25);
      float a = pow(f, 2.0) * 1.15 + 0.05 * smoothstep(0.2, -1.0, vP.y);
      gl_FragColor = vec4(c * a * uGlow, 1.0);
    }`,
});
const sheen = new THREE.Mesh(bodyGeo, sheenMat);
sheen.scale.setScalar(1.004);
jelly.add(sheen);

const wobbleAmp = calm ? 0.3 : 1;
// Форма: мягкая звёздочка с пятью лучами + желейное колыхание.
function radius(x, y, z, t) {
  const a = Math.atan2(y, x);
  const w = x * x + y * y;
  const arm = Math.pow(0.5 + 0.5 * Math.cos(5 * (a - Math.PI / 2)), 2);
  return 1 + 0.3 * arm * w
    + wobbleAmp * (0.035 * Math.sin(3.1 * x + t * 1.9) * Math.sin(2.7 * y + t * 1.4)
                 + 0.025 * Math.sin(4 * z + 2.3 * x + t * 2.3));
}
const DEPTH = 0.72; // сплюснута спереди назад, как плюшевая звёздочка

// Глаза: тёмные глянцевые, с голубой радужкой снизу и двумя бликами.
// Стоят чуть перед поверхностью, чтобы стекло их не искажало.
const irisTex = (() => {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d');
  const gr = g.createRadialGradient(64, 92, 4, 64, 80, 64);
  gr.addColorStop(0, 'rgba(120,200,255,1)');
  gr.addColorStop(0.45, 'rgba(60,110,255,0.75)');
  gr.addColorStop(1, 'rgba(20,30,120,0)');
  g.fillStyle = gr;
  g.fillRect(0, 0, 128, 128);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
})();
const eyeGeo = new THREE.SphereGeometry(0.17, 40, 28);
const eyeMat = new THREE.MeshPhysicalMaterial({
  color: 0x03051a, roughness: 0.3, clearcoat: 0.7, clearcoatRoughness: 0.08, envMapIntensity: 0.12,
  transparent: true, // прозрачные объекты не попадают в буфер преломления — стекло не «двоит» глаза
});
const irisMat = new THREE.MeshBasicMaterial({ map: irisTex, transparent: true, depthWrite: false });
const glintMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(0xffffff).multiplyScalar(1.5), transparent: true });
const EYE_DEPTH = 0.17 * 0.42; // передняя точка сплюснутого шара
const eyes = [-1, 1].map((side) => {
  const g = new THREE.Group();
  const ball = new THREE.Mesh(eyeGeo, eyeMat);
  ball.scale.set(0.8, 1.12, 0.42);
  const iris = new THREE.Mesh(new THREE.CircleGeometry(0.12, 32), irisMat);
  iris.scale.set(0.95, 1.25, 1);
  iris.position.set(0, -0.02, EYE_DEPTH + 0.002);
  const big = new THREE.Mesh(new THREE.SphereGeometry(0.042, 16, 12), glintMat);
  big.position.set(-0.04 * side, 0.075, EYE_DEPTH + 0.01);
  big.scale.z = 0.4;
  const small = new THREE.Mesh(new THREE.SphereGeometry(0.019, 12, 8), glintMat);
  small.position.set(0.035 * side, -0.035, EYE_DEPTH + 0.01);
  small.scale.z = 0.4;
  ball.renderOrder = 1; iris.renderOrder = 2; big.renderOrder = small.renderOrder = 3;
  g.add(ball, iris, big, small);
  g.userData.side = side;
  jelly.add(g);
  return g;
});
const EYE_X = 0.3, EYE_Y = 0.1;

// ---------- Постобработка: мягкое свечение ----------
const composer = new EffectComposer(renderer);
composer.addPass(new RenderPass(scene, camera));
const bloom = new UnrealBloomPass(new THREE.Vector2(innerWidth, innerHeight), 0.55, 0.65, 0.88);
composer.addPass(bloom);
composer.addPass(new OutputPass());
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;

// ---------- Взаимодействие ----------
const pointer = new THREE.Vector2(0, 0);
const look = new THREE.Vector2(0, 0);
addEventListener('pointermove', (e) => {
  pointer.set((e.clientX / innerWidth) * 2 - 1, -((e.clientY / innerHeight) * 2 - 1));
});

// Клик по самой желешке (холст под контентом, поэтому проверяем попадание сами).
let squish = 0, squishV = 0;
const screenPos = new THREE.Vector3();
addEventListener('pointerdown', (e) => {
  if (e.target.closest('a, button')) return;
  screenPos.copy(jelly.position).project(camera);
  const sx = (screenPos.x + 1) / 2 * innerWidth, sy = (1 - screenPos.y) / 2 * innerHeight;
  const rPx = 1.25 * jelly.scale.x / viewH * innerHeight;
  if (Math.hypot(e.clientX - sx, e.clientY - sy) > rPx) return;
  squishV += 5;
  blinkAt(clock.getElapsedTime());
});

// Моргание: быстрое закрытие и чуть более медленное открытие, иногда дважды.
let blinkStart = -1, nextBlink = 1.9;
const BLINK = 0.17;
function blinkAt(t) { blinkStart = t; }
function lid(t) {
  if (blinkStart < 0) return 1;
  const p = (t - blinkStart) / BLINK;
  if (p >= 1) return 1;
  return 1 - 0.94 * Math.sin(Math.PI * Math.pow(p, 0.8));
}

const elasticOut = (x) => x <= 0 ? 0 : x >= 1 ? 1
  : Math.pow(2, -10 * x) * Math.sin((x * 10 - 0.75) * (2 * Math.PI) / 3) + 1;
const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

// ---------- Размеры и место желешки после интро ----------
// Компьютер: справа от текста. Телефон: сверху, над заголовком.
let viewH = 1;
const home = { x: 0, y: 0, s: 1 };
function resize() {
  const w = innerWidth, h = innerHeight, aspect = w / h;
  camera.aspect = aspect;
  camera.position.set(0, 0, aspect < 1 ? 7.2 / Math.max(aspect, 0.5) * 0.62 : 7.2);
  camera.updateProjectionMatrix();
  viewH = 2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * camera.position.z;
  const viewW = viewH * aspect;
  if (w > 820) Object.assign(home, { x: viewW * 0.25, y: viewH * 0.02, s: 0.82 });
  else Object.assign(home, { x: 0, y: viewH * 0.23, s: 0.62 });
  renderer.setSize(w, h);
  composer.setSize(w, h);
  bg.material.uniforms.uAspect.value = aspect;
}
addEventListener('resize', resize);
resize();

// ---------- Кадр ----------
const clock = new THREE.Clock();
const tmp = new THREE.Vector3();
let lastT = 0;
const REVEAL = 2.5;   // после первого моргания желешка уплывает, проявляется контент
const MOVE = 1.3;
let ready = false, revealed = false;
const easeInOut = (x) => x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;

// Отладка: ?t=2.5 рисует один кадр на заданной секунде и останавливается
// (для скриншотов на машинах без видеокарты).
const freezeAt = parseFloat(new URLSearchParams(location.search).get('t'));

function frame() {
  const t = Number.isFinite(freezeAt) ? freezeAt : clock.getElapsedTime();
  const dt = Math.min(0.05, t - lastT);
  lastT = t;

  if (!ready) { ready = true; window.__loaderDone?.(); }
  if (!revealed && t >= REVEAL) { revealed = true; document.body.classList.add('is-revealed'); }
  const place = easeInOut(smooth(REVEAL, REVEAL + MOVE, t));
  const scrollK = Math.min(1.5, scrollY / innerHeight);

  // Появление: фон проступает, затем желешка «выпрыгивает» с пружинкой.
  const appear = elasticOut((t - 0.45) / 1.4);
  const glow = smooth(0.4, 2.0, t);
  bg.material.uniforms.uTime.value = t;
  bg.material.uniforms.uFade.value = smooth(0, 1.2, t);

  // Деформация тела.
  const pos = posAttr.array;
  for (let i = 0; i < pos.length; i += 3) {
    const x = dirs[i], y = dirs[i + 1], z = dirs[i + 2];
    const r = radius(x, y, z, t);
    pos[i] = x * r;
    pos[i + 1] = y * r;
    pos[i + 2] = z * r * DEPTH;
  }
  posAttr.needsUpdate = true;
  bodyGeo.computeVertexNormals();
  bodyGeo.computeBoundingSphere();

  // Глаза сидят на передней поверхности и следуют за её колыханием.
  look.lerp(pointer, 1 - Math.pow(0.002, dt));
  const open = lid(t);
  if (t >= nextBlink) {
    blinkAt(t);
    nextBlink = t + (Math.random() < 0.3 ? 0.3 : 2.2 + Math.random() * 3.2);
  }
  for (const g of eyes) {
    const ex = g.userData.side * EYE_X + look.x * 0.05;
    const ey = EYE_Y + look.y * 0.04;
    tmp.set(ex, ey, 0.92).normalize();
    const r = radius(tmp.x, tmp.y, tmp.z, t);
    g.position.set(tmp.x * r, tmp.y * r, tmp.z * r * DEPTH + 0.02);
    g.lookAt(g.position.x * 2.2, g.position.y * 2.2, 3);
    g.scale.set(1, open, 1);
  }

  sheenMat.uniforms.uTime.value = t;
  sheenMat.uniforms.uGlow.value = glow;

  // Пружинка от клика.
  squishV += (-140 * squish - 10 * squishV) * dt;
  squish += squishV * dt;

  // Дыхание, парение, поворот к курсору.
  const breath = Math.sin(t * 2) * 0.016;
  const s = Math.max(0.0001, appear) * (1 + (home.s - 1) * place);
  jelly.scale.set(s * (1 + breath + 0.12 * squish), s * (1 - breath - 0.16 * squish), s);
  jelly.position.x = home.x * place;
  jelly.position.y = (calm ? 0 : Math.sin(t * 1.1) * 0.07) - (1 - Math.min(1, appear)) * 0.4
    + home.y * place + scrollK * viewH * 0.62; // при прокрутке уплывает вверх медленнее текста
  jelly.rotation.y = look.x * 0.45 + (1 - glow) * -0.8;
  jelly.rotation.x = -look.y * 0.28;
  jelly.rotation.z = calm ? 0 : Math.sin(t * 0.7) * 0.05;

  // Свечение: ореол дышит, bloom набирает силу вместе с появлением.
  halo.material.opacity = glow * (0.5 + 0.08 * Math.sin(t * 1.6));
  halo.position.x = jelly.position.x;
  halo.position.y = jelly.position.y;
  halo.scale.setScalar(5.2 * Math.max(0.2, appear) * (1 + (home.s - 1) * place) * (1 + 0.03 * Math.sin(t * 1.6)));
  bloom.strength = 0.25 + 0.4 * glow;

  composer.render();
}

if (Number.isFinite(freezeAt)) { window.__j = { renderer, composer, scene, camera, bg, bloom, frame }; document.body.classList.add('notrans'); nextBlink = Infinity;
  if (new URLSearchParams(location.search).has('blink')) blinkStart = freezeAt - BLINK * 0.45; frame(); document.body.dataset.ready = '1'; }
else renderer.setAnimationLoop(frame);
