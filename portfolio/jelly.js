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

// Таймлайн интро (секунды от вспышки, которую запускает fx.js).
const REVEAL = 2.2;     // желешка начинает уплывать на место, проявляется контент
const MOVE = 1.3;
const ASM_DELAY = 0.35; // старт сборки интерфейса из искр
const FIRST_BLINK = 1.45;

// Отладка (fx.js читает те же параметры): один застывший кадр для скриншотов
// на машинах без видеокарты. ?t — секунда интро, ?burst — секунда вспышки,
// ?asm — секунда сборки, ?loader — доля загрузки.
const Q = new URLSearchParams(location.search);
const num = (k) => { const v = parseFloat(Q.get(k)); return Number.isFinite(v) ? v : null; };
const FREEZE = num('t') ?? (num('asm') !== null ? REVEAL + ASM_DELAY + num('asm')
  : num('burst') !== null ? num('burst') - 0.14 : num('loader') !== null ? -1 : null);

let renderer;
try {
  renderer = new THREE.WebGLRenderer({
    antialias: true, powerPreference: 'high-performance',
    preserveDrawingBuffer: FREEZE !== null, // для скриншотов в отладке
  });
} catch (e) {
  // Без WebGL: спидометр доиграет, а контент проявится без желешки.
  window.__fx?.ready();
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

// ---------- Фон: глубокий синий со стеклянными волнами ----------
// Как на референсе: толстые гладкие стеклянные полосы-волны с объёмом —
// у каждой посчитана нормаль, есть блик, яркий френелевский край с
// переливом и тёмная глубина; дальние волны размыты («глубина резкости»).
// Фон — часть сцены (а не CSS), чтобы стекло желешки его преломляло.
const bg = new THREE.Mesh(
  new THREE.PlaneGeometry(2, 2),
  new THREE.ShaderMaterial({
    depthWrite: false,
    uniforms: { uTime: { value: 0 }, uAspect: { value: 1 }, uWide: { value: 1 } },
    vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.9999, 1.0); }`,
    fragmentShader: `
      varying vec2 vUv; uniform float uTime, uAspect, uWide;
      float hash(vec2 p){ return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
      vec3 irid(float h){ return 0.5 + 0.5 * cos(6.2831 * (h + vec3(0.0, 0.33, 0.67))); }

      // Стеклянная волна. rgb — цвет, a — покрытие.
      vec4 wave(vec2 p, float ang, float off, float wid, float ph, float t, float soft, vec3 L){
        float c = cos(ang), s = sin(ang);
        vec2 q = vec2(c * p.x - s * p.y, s * p.x + c * p.y);
        float k1 = q.x * 1.25 + t * 0.45 + ph;
        float axis = off + 0.2 * sin(k1) + 0.06 * sin(q.x * 2.7 - t * 0.35 + ph * 1.7);
        float slope = 0.25 * cos(k1) + 0.16 * cos(q.x * 2.7 - t * 0.35 + ph * 1.7);
        float twist = 1.2 * sin(q.x * 0.85 + t * 0.3 + ph * 0.7);
        float w = wid * (0.75 + 0.25 * sin(q.x * 1.05 + ph + t * 0.25));
        w *= 0.55 + 0.45 * abs(cos(twist));                 // поворот ленты сужает её
        float u = (q.y - axis) / max(w, 1e-3);
        float au = abs(u);
        float cover = smoothstep(1.0, 1.0 - soft, au);
        if (cover <= 0.0) return vec4(0.0);

        // Нормаль скруглённого сечения, повёрнутая «скруткой» и наклоном оси.
        float nz0 = sqrt(max(0.0, 1.0 - u * u));
        float ct = cos(twist), st = sin(twist) * 0.6;
        vec3 nl = vec3(0.0, u * ct - nz0 * st, abs(u * st + nz0 * ct) + 1e-3); // не даём нормали стать нулевой
        nl.x = -slope * nl.y;
        nl = normalize(nl);
        vec3 n = vec3(c * nl.x + s * nl.y, -s * nl.x + c * nl.y, nl.z);

        float diff = max(dot(n, L), 0.0);
        float spec = pow(max(dot(reflect(-L, n), vec3(0.0, 0.0, 1.0)), 0.0), 40.0);
        float fres = pow(clamp(1.0 - n.z, 0.0, 1.0), 2.2); // clamp: иначе на GPU pow(<0) = NaN и кадр чернеет
        vec3 tint = irid(n.x * 0.4 + n.y * 0.3 + q.x * 0.1 + t * 0.06 + ph);
        vec3 deep = vec3(0.07, 0.2, 1.0);
        vec3 col = deep * (0.22 + 1.05 * diff)
                 + fres * mix(vec3(0.45, 0.78, 1.0), tint, 0.55) * 1.25
                 + spec * vec3(1.0) * 1.4
                 + tint * 0.05;
        return vec4(col, cover * (0.8 + 0.2 * fres));
      }

      void main(){
        vec2 p = (vUv - 0.5) * vec2(uAspect, 1.0);
        float t = uTime * 0.16;
        vec3 L = normalize(vec3(-0.45, 0.65, 0.62));

        // Основа: насыщенный синий, к левому краю и низу — глубже.
        vec3 col = mix(vec3(0.003, 0.006, 0.05), vec3(0.02, 0.05, 0.34),
                       smoothstep(-0.8, 0.8, p.y * 0.55 + p.x * 0.6));
        vec2 lp = p - vec2(0.42 * uWide, 0.06);
        col += vec3(0.03, 0.06, 0.36) * exp(-dot(lp, lp) * 3.5);  // свет за желешкой

        // Сзади — размытые волны, спереди — чёткие (рисуем от дальних к ближним).
        // Там, где текст, волны почти гаснут — как на референсе:
        // на широких экранах текст слева, на телефоне — в нижней половине.
        float keep = mix(mix(0.12, 1.0, smoothstep(-0.02, 0.28, p.y)),
                         mix(0.12, 1.0, smoothstep(-0.25, 0.3, p.x)), uWide);
        vec4 w;
        w = wave(p, -0.55, 0.62, 0.12, 3.0, t, 0.6, L);  col = mix(col, w.rgb * 0.6, w.a * 0.35 * keep);
        w = wave(p,  0.45, 0.10, 0.10, 5.1, t, 0.5, L);  col = mix(col, w.rgb * 0.7, w.a * 0.45 * keep);
        w = wave(p,  0.30, 0.02, 0.15, 2.6, t, 0.12, L); col = mix(col, w.rgb * 0.85, w.a * 0.85 * keep); // за желешкой
        w = wave(p,  0.85, 0.66, 0.30, 1.0, t, 0.05, L); col = mix(col, w.rgb, w.a * keep);               // большая сверху справа
        w = wave(p, -0.18,-0.43, 0.30, 0.0, t, 0.05, L); col = mix(col, w.rgb, w.a * keep);               // большая снизу

        // Боке: редкие мягкие огоньки.
        for (int i = 0; i < 7; i++) {
          float fi = float(i);
          vec2 c = vec2(hash(vec2(fi, 1.7)) - 0.5, hash(vec2(fi, 9.1)) - 0.5) * vec2(uAspect, 1.0);
          c += 0.03 * vec2(sin(t * 1.3 + fi), cos(t * 1.1 + fi * 2.0));
          float sz = 0.008 + 0.02 * hash(vec2(fi, 4.4));
          col += vec3(0.25, 0.4, 0.9) * 0.18 * smoothstep(sz, sz * 0.3, length(p - c));
        }

        // Под текстом чуть темнее — для читаемости.
        col *= mix(mix(0.6, 1.0, smoothstep(-0.5, 0.15, p.y)),
                   mix(0.5, 1.0, smoothstep(-0.95, 0.1, p.x / max(uAspect * 0.5, 0.5))), uWide);
        col *= 1.0 - 0.3 * dot(p, p);                      // виньетка
        col += (hash(vUv * 1024.0 + uTime) - 0.5) / 255.0; // зерно против полос
        // Страховка: один NaN в фоне через преломление и bloom чернит весь кадр.
        if (any(isnan(col)) || any(isinf(col))) col = vec3(0.02, 0.05, 0.3);
        gl_FragColor = vec4(max(col, 0.0), 1.0);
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
  iridescenceThicknessRange: [100, 1200],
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
      float h = atan(vP.y, vP.x + 1e-5) / 6.2831 + vP.z * 0.3 + uTime * 0.05;
      vec3 c = 0.5 + 0.5 * cos(6.2831 * (h + vec3(0.0, 0.33, 0.67)));   // радуга
      c = mix(c, vec3(1.0, 0.45, 0.9), 0.25);
      float a = pow(f, 2.0) * 1.45 + 0.05 * smoothstep(0.2, -1.0, vP.y);
      gl_FragColor = vec4(c * a * uGlow, 1.0);
    }`,
});
const sheen = new THREE.Mesh(bodyGeo, sheenMat);
sheen.scale.setScalar(1.004);
jelly.add(sheen);

const wobbleAmp = calm ? 0.3 : 1;
// Форма: круглое тело с мягкими колючками. Оси колючек — равномерно по сфере
// (спираль Фибоначчи); спереди, где глаза, колючки сходят на нет.
const SPIKES = [];
{
  const N = 16;
  for (let i = 0; i < N; i++) {
    const y = 1 - (i + 0.5) / N * 2, r = Math.sqrt(1 - y * y), phi = i * 2.399963;
    const x = Math.cos(phi) * r, z = Math.sin(phi) * r;
    const front = THREE.MathUtils.smoothstep(z, 0.45, 0.85) * (1 - THREE.MathUtils.smoothstep(Math.abs(y), 0.35, 0.7));
    SPIKES.push({ x, y, z, amp: 0.34 * (1 - front), ph: i * 1.7 });
  }
}
// Мягкий конус: широкое основание + скруглённый кончик.
function spikeShape(x, y, z) {
  let best = 0, bestI = 0;
  for (let i = 0; i < SPIKES.length; i++) {
    const s = SPIKES[i];
    const c = x * s.x + y * s.y + z * s.z;
    if (c <= 0) continue;
    const c2 = c * c, c4 = c2 * c2, c8 = c4 * c4, c12 = c8 * c4;
    const v = s.amp * (0.55 * c12 + 0.45 * c12 * c12 * c12 * c4); // основание c^12 + мягкий кончик c^40
    if (v > best) { best = v; bestI = i; }
  }
  return [best, bestI];
}
function radius(x, y, z, t, bump, spikeI) {
  if (bump === undefined) [bump, spikeI] = spikeShape(x, y, z);
  const pulse = 1 + 0.16 * Math.sin(t * 1.8 + SPIKES[spikeI].ph) * wobbleAmp; // колючки «дышат» вразнобой
  return 1 + bump * pulse
    + wobbleAmp * (0.028 * Math.sin(3.1 * x + t * 1.9) * Math.sin(2.7 * y + t * 1.4)
                 + 0.02 * Math.sin(4 * z + 2.3 * x + t * 2.3));
}
const DEPTH = 0.9; // почти шар, чуть сплюснут спереди назад
// Колючки неподвижны относительно тела — считаем один раз на вершину.
const vBump = new Float32Array(dirs.length / 3);
const vSpike = new Uint8Array(dirs.length / 3);
for (let i = 0, j = 0; i < dirs.length; i += 3, j++) {
  const [b, k] = spikeShape(dirs[i], dirs[i + 1], dirs[i + 2]);
  vBump[j] = b; vSpike[j] = k;
}

// Глаза — стеклянные шарики, как на референсе: тёмно-синий центр, светлый
// голубой серп сверху, радужный ободок снизу слева, тонкое светлое кольцо
// и два блика справа сверху. Купол с нарисованной текстурой + объёмные блики.
const eyeTex = (() => {
  const S = 256, c = document.createElement('canvas');
  c.width = c.height = S;
  const g = c.getContext('2d');
  const R = S / 2 - 4;
  g.save();
  g.beginPath(); g.arc(S / 2, S / 2, R, 0, Math.PI * 2); g.clip();
  // Глубина: тёмный центр, к низу — насыщенный синий.
  let gr = g.createRadialGradient(S * 0.46, S * 0.44, 4, S / 2, S / 2, R);
  gr.addColorStop(0, '#050838'); gr.addColorStop(0.55, '#0a1670'); gr.addColorStop(1, '#1838d8');
  g.fillStyle = gr; g.fillRect(0, 0, S, S);
  gr = g.createRadialGradient(S * 0.5, S * 0.78, 6, S * 0.5, S * 0.7, R * 0.9);
  gr.addColorStop(0, 'rgba(70,150,255,0.95)'); gr.addColorStop(1, 'rgba(40,90,255,0)');
  g.fillStyle = gr; g.fillRect(0, 0, S, S);
  // Светлый серп сверху слева.
  g.lineCap = 'round';
  g.strokeStyle = 'rgba(150,215,255,0.55)'; g.lineWidth = 16;
  g.filter = 'blur(3px)';
  g.beginPath(); g.arc(S / 2, S / 2, R * 0.8, Math.PI * 1.05, Math.PI * 1.55); g.stroke();
  // Радужный ободок снизу слева.
  const rim = [[255, 120, 210], [255, 220, 120], [120, 230, 255], [150, 130, 255]];
  for (let i = 0; i < rim.length; i++) {
    const a0 = Math.PI * (0.45 + i * 0.16), a1 = a0 + Math.PI * 0.2;
    g.strokeStyle = `rgba(${rim[i]},0.8)`; g.lineWidth = 12;
    g.beginPath(); g.arc(S / 2, S / 2, R * 0.9, a0, a1); g.stroke();
  }
  g.filter = 'none';
  g.restore();
  // Тонкое светлое кольцо.
  g.strokeStyle = 'rgba(175,205,255,0.85)'; g.lineWidth = 5;
  g.beginPath(); g.arc(S / 2, S / 2, R - 1, 0, Math.PI * 2); g.stroke();
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
})();
const EYE_R = 0.22;
// Купол: передняя полусфера, текстура проецируется спереди.
const eyeGeo = (() => {
  const geo = new THREE.SphereGeometry(EYE_R, 48, 24, 0, Math.PI * 2, 0, Math.PI / 2);
  geo.rotateX(Math.PI / 2);
  const pos = geo.getAttribute('position'), uv = geo.getAttribute('uv');
  for (let i = 0; i < pos.count; i++) uv.setXY(i, pos.getX(i) / (2 * EYE_R) + 0.5, pos.getY(i) / (2 * EYE_R) + 0.5);
  return geo;
})();
// transparent: прозрачные объекты не попадают в буфер преломления — стекло не «двоит» глаза.
const eyeMat = new THREE.MeshBasicMaterial({ map: eyeTex, transparent: true });
const glintMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(0xffffff).multiplyScalar(1.6), transparent: true });
const EYE_DEPTH = EYE_R * 0.5; // передняя точка сплюснутого купола
const eyes = [-1, 1].map((side) => {
  const g = new THREE.Group();
  const ball = new THREE.Mesh(eyeGeo, eyeMat);
  ball.scale.z = 0.5;
  const big = new THREE.Mesh(new THREE.SphereGeometry(0.04, 16, 12), glintMat);
  big.position.set(0.06, 0.07, EYE_DEPTH * 0.85);
  big.scale.set(0.75, 1.15, 0.4);
  const small = new THREE.Mesh(new THREE.SphereGeometry(0.018, 12, 8), glintMat);
  small.position.set(0.075, 0.0, EYE_DEPTH * 0.9);
  small.scale.z = 0.4;
  ball.renderOrder = 1; big.renderOrder = small.renderOrder = 3;
  g.add(ball, big, small);
  g.userData.side = side;
  jelly.add(g);
  return g;
});
const EYE_X = 0.36, EYE_Y = 0.12;

// ---------- Постобработка: мягкое свечение ----------
const composer = new EffectComposer(renderer);
composer.addPass(new RenderPass(scene, camera));
const bloom = new UnrealBloomPass(new THREE.Vector2(innerWidth, innerHeight), 0.5, 0.35, 0.9);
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
  blinkAt(introT);
});

// Моргание: быстрое закрытие и чуть более медленное открытие, иногда дважды.
let blinkStart = -1, nextBlink = FIRST_BLINK;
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
  bg.material.uniforms.uWide.value = w > 820 ? 1 : 0;
}
addEventListener('resize', resize);
resize();

// ---------- Кадр ----------
const clock = new THREE.Clock();
const tmp = new THREE.Vector3();
let lastT = 0, introT = -1;
let introStart = Infinity;          // ставит fx.js в момент вспышки
let ready = false, revealed = false, assembled = false;
const easeInOut = (x) => x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
window.__startIntro = () => { introStart = clock.getElapsedTime(); };
window.__jellyScreen = () => {
  camera.updateMatrixWorld();
  screenPos.copy(jelly.position).project(camera);
  return {
    x: (screenPos.x + 1) / 2 * innerWidth,
    y: (1 - screenPos.y) / 2 * innerHeight,
    r: 1.1 * jelly.scale.x / viewH * innerHeight,
  };
};

function frame() {
  const now = FREEZE !== null ? Math.max(FREEZE, 0) + 3 : clock.getElapsedTime(); // колыхание и фон
  const t = FREEZE !== null ? FREEZE : now - introStart;                          // время интро
  introT = t;
  const dt = Math.min(0.05, Math.max(0, now - lastT));
  lastT = now;

  if (!ready) { ready = true; window.__fx?.ready(); }
  if (!revealed && t >= REVEAL) { revealed = true; document.body.classList.add('is-revealed'); }
  const place = easeInOut(smooth(REVEAL, REVEAL + MOVE, t));
  const scrollK = Math.min(1.5, scrollY / innerHeight);

  // Появление: из вспышки желешка «выпрыгивает» с пружинкой.
  const appear = elasticOut((t - 0.02) / 1.35);
  const glow = smooth(0, 1.3, t);
  bg.material.uniforms.uTime.value = now;

  // Деформация тела.
  const pos = posAttr.array;
  for (let i = 0, j = 0; i < pos.length; i += 3, j++) {
    const x = dirs[i], y = dirs[i + 1], z = dirs[i + 2];
    const r = radius(x, y, z, now, vBump[j], vSpike[j]);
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
    const r = radius(tmp.x, tmp.y, tmp.z, now);
    g.position.set(tmp.x * r, tmp.y * r, tmp.z * r * DEPTH + 0.02);
    g.lookAt(g.position.x * 2.2, g.position.y * 2.2, 3);
    g.scale.set(1, open, 1);
  }

  sheenMat.uniforms.uTime.value = now;
  sheenMat.uniforms.uGlow.value = glow;

  // Пружинка от клика.
  squishV += (-140 * squish - 10 * squishV) * dt;
  squish += squishV * dt;

  // Дыхание, парение, поворот к курсору.
  const breath = Math.sin(now * 2) * 0.016;
  const s = Math.max(0.0001, appear) * (1 + (home.s - 1) * place);
  jelly.scale.set(s * (1 + breath + 0.12 * squish), s * (1 - breath - 0.16 * squish), s);
  jelly.position.x = home.x * place;
  jelly.position.y = (calm ? 0 : Math.sin(now * 1.1) * 0.07) * Math.min(1, appear)
    + home.y * place + scrollK * viewH * 0.62; // при прокрутке уплывает вверх медленнее текста
  jelly.rotation.y = look.x * 0.45 + (1 - glow) * -0.8;
  jelly.rotation.x = -look.y * 0.28;
  jelly.rotation.z = calm ? 0 : Math.sin(now * 0.7) * 0.05;

  // Свечение: ореол дышит, bloom набирает силу вместе с появлением.
  halo.material.opacity = glow * (0.5 + 0.08 * Math.sin(now * 1.6));
  halo.position.x = jelly.position.x;
  halo.position.y = jelly.position.y;
  halo.scale.setScalar(5.2 * Math.max(0.2, appear) * (1 + (home.s - 1) * place) * (1 + 0.03 * Math.sin(now * 1.6)));
  bloom.strength = 0.2 + 0.3 * glow;

  composer.render();

  // Сборка интерфейса — после рендера, когда позиция желешки на экране известна.
  if (!assembled && t >= REVEAL + ASM_DELAY) {
    assembled = true;
    // В отладке ?t — сразу всё видно; ?asm — застывший кадр сборки.
    if (num('t') !== null) window.__fx?.revealAll();
    else window.__fx?.assemble(num('asm'));
  }
}

if (FREEZE !== null) {
  window.__j = { renderer, composer, scene, camera, bg, bloom, frame };
  nextBlink = Infinity;
  if (Q.has('blink')) blinkStart = FREEZE - BLINK * 0.45;
  frame();
} else renderer.setAnimationLoop(frame);
