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

const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;

// ---------- Качество: от самых слабых устройств до мощных ----------
// Стартовый уровень выбирает fx.js по железу (ядра, память, экран, экономия
// трафика); здесь он уточняется по видеокарте и дальше подстраивается по
// реальному времени кадра: сначала падает разрешение, потом уровень.
//  dpr      — потолок плотности пикселей
//  detail   — детализация тела (вершин ≈ 10·detail²)
//  bloom    — свечение (полноэкранная постобработка)
//  glass    — настоящее преломление (лишний проход рендера сцены)
//  bgScale  — разрешение фона относительно экрана (он плавный — можно мельче)
//  bgEvery  — фон обновляется раз в N кадров (он медленный)
//  fps      — потолок кадров в секунду (0 — без потолка: каждый кадр экрана,
//             иначе на 144 Гц пропуски кадров идут неровно и движение дёргается)
const TIERS = [
  { dpr: 1,   detail: 16, bloom: false, glass: false, bgScale: 0.3,  bgEvery: 3, fps: 30 },
  { dpr: 1.5, detail: 28, bloom: true,  glass: true,  bgScale: 0.42, bgEvery: 1, fps: 0, bloomScale: 0.5 },
  { dpr: 2,   detail: 38, bloom: true,  glass: true,  bgScale: 0.75,  bgEvery: 1, fps: 0, bloomScale: 1 },
];
let tier = window.__QUALITY?.tier ?? 2;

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
    antialias: tier >= 2, // MSAA дорог на мобильных; на слабых сглаживание даёт мягкость стекла
    powerPreference: 'high-performance',
    preserveDrawingBuffer: FREEZE !== null, // для скриншотов в отладке
  });
} catch (e) {
  // Без WebGL: спидометр доиграет, а контент проявится без желешки.
  window.__fx?.ready();
  throw e;
}
// Программный рендер и старые мобильные видеокарты — сразу на минимум.
{
  const gl = renderer.getContext();
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  const gpu = String(info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
  if (!window.__QUALITY?.forced && /SwiftShader|llvmpipe|softpipe|Software|Basic Render|Mali-[4T]\d{1,2}\b|Adreno \(TM\) [1-5]\d\d\b|PowerVR (SGX|Rogue G)/i.test(gpu)) tier = 0;
}
renderer.setSize(innerWidth, innerHeight);
renderer.domElement.className = 'scene';
document.body.prepend(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(35, innerWidth / innerHeight, 0.1, 100);

const pmrem = new THREE.PMREMGenerator(renderer);
// Своё окружение для отражений: мягкое цветное «небо» без ламп-прямоугольников
// (у RoomEnvironment они дают квадратные блики на стекле).
// Строится в start(), а не при загрузке модуля, — чтобы не блокировать спидометр.
function buildEnv() {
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
  pmrem.dispose();
}

// ---------- Фон: многослойные волны из глубины фона + жидкое стекло ----------
// Несколько слоёв глубины, как на референсе:
//  1) основа — глубокий королевский синий с мягкой шёлковой текстурой;
//  2) атласные волны, вырастающие прямо из цвета фона: с одной стороны отбрасывают
//     мягкую тень на слой позади, на гребне ловят голубой/кобальтовый свет и снова
//     растворяются в глубине фона (эффект объёмных слоёв, не плоская картинка);
//  3) передний план — толстые капли жидкого стекла с переливом, каустиками и бликом.
// Фон — часть сцены (через текстуру), чтобы стекло желешки его преломляло.
const bg = new THREE.Mesh(
  new THREE.PlaneGeometry(2, 2),
  new THREE.ShaderMaterial({
    depthWrite: false,
    uniforms: { uTime: { value: 0 }, uAspect: { value: 1 }, uWide: { value: 1 }, uLite: { value: 0 } },
    vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.9999, 1.0); }`,
    fragmentShader: `
      varying vec2 vUv; uniform float uTime, uAspect, uWide, uLite;
      float hash(vec2 p){ return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
      float vnoise(vec2 p){
        vec2 i = floor(p), f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
                   mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
      }
      float fbm(vec2 p){
        float v = 0.0, a = 0.55;
        mat2 m = mat2(0.8, 0.6, -0.6, 0.8);
        for (int i = 0; i < 3; i++) {
          v += a * vnoise(p);
          p = m * p * 2.02 + vec2(1.7, 3.1);
          a *= 0.48;
        }
        return v;
      }
      // Пастельный перелив строго в палитре референса: ледяной голубой → индиго → сирень → нежно-розовый (без болотно-зелёного).
      vec3 irid(float h){
        float u = 0.5 + 0.5 * sin(6.2831 * h);
        float v = 0.5 + 0.5 * cos(6.2831 * h * 0.7 + 1.1);
        vec3 cyan = vec3(0.45, 0.86, 1.0);
        vec3 blue = vec3(0.32, 0.48, 1.0);
        vec3 rose = vec3(0.95, 0.58, 0.98);
        return mix(mix(blue, cyan, u), rose, v * 0.68);
      }

      // Волна, вырастающая прямо из цвета фона:
      //  d > 0 — тело волны (гребень светится, вглубь плавно сливается с фоном);
      //  d < 0 — мягкая тень на слой позади, создающая ощущение реальной глубины.
      vec3 blendFold(vec3 bgCol, float d, vec3 deepCol, vec3 rimCol, float rimW, float bodyW, float shadowW, float tex, float mask){
        float m = clamp(mask, 0.0, 1.0);
        if (m < 0.002) return bgCol;
        // Тень под гребнем на предыдущем слое (ambient occlusion).
        float sh = exp(-max(-d, 0.0) / shadowW) * step(d, 0.02);
        vec3 res = bgCol * (1.0 - 0.44 * sh * m);
        // Тело волны: от яркого шёлкового гребня плавно уходит обратно в цвет фона/глубины.
        float inBody = smoothstep(-0.006, 0.012, d);
        float crest = exp(-max(d, 0.0) / rimW);
        float bodyFade = exp(-max(d, 0.0) / bodyW);
        float sharpRim = exp(-pow(max(d - 0.004, 0.0) / (rimW * 0.28), 2.0));
        vec3 waveCol = mix(bgCol, deepCol, 0.72 * bodyFade + 0.18);
        waveCol += rimCol * (crest * (0.48 + 0.26 * tex) + sharpRim * 0.52);
        return mix(res, waveCol, inBody * m);
      }

      // Поля расстояний (>0 — внутри формы жидкого стекла). k — номер формы.
      float field(int k, vec2 p, float t){
        if (k == 0) {        // большая капля сверху справа
          float edge = 0.42 - 0.52 * p.x + 0.095 * sin(p.x * 2.9 + t * 0.55) + 0.038 * sin(p.x * 6.2 - t * 0.4);
          return p.y - edge;
        } else if (k == 1) { // передняя волна жидкого стекла снизу справа
          float edge = -0.30 + 0.115 * sin(p.x * 2.4 + 0.9 + t * 0.48) + 0.045 * sin(p.x * 5.3 - t * 0.35) + 0.14 * p.x;
          return edge - p.y;
        }
        // мягкая внутренняя стеклянная волна-складка за передней каплей (без резкого шва по центру)
        float edge = -0.14 + 0.14 * sin(p.x * 2.1 - 0.55 + t * 0.42) + 0.04 * sin(p.x * 4.8 + t * 0.3) + 0.08 * p.x;
        return edge - p.y;
      }

      // Капля жидкого стекла: скруглённый объём, пастельный перелив, шёлковая текстура внутри.
      vec4 glass(int k, vec2 p, float t, float W, vec3 L, float focus, float tex){
        float e = 0.0025;
        float d0 = field(k, p, t);
        if (d0 < -0.04) return vec4(0.0);
        vec2 g = vec2(field(k, p + vec2(e, 0.0), t) - field(k, p - vec2(e, 0.0), t),
                      field(k, p + vec2(0.0, e), t) - field(k, p - vec2(0.0, e), t)) / (2.0 * e);
        float gl = max(length(g), 1e-3);
        float d = d0 / gl;
        vec2 dir = g / gl;
        float u = clamp(d / W, 0.0, 1.0);
        float slope = (1.0 - u) / sqrt(max(1.0 - (1.0 - u) * (1.0 - u), 1e-3));
        vec3 n = normalize(vec3(-dir * min(slope, 6.0) * 0.55, 1.0));

        float diff = max(dot(n, L), 0.0);
        float spec = pow(max(dot(reflect(-L, n), vec3(0.0, 0.0, 1.0)), 0.0), mix(16.0, 64.0, focus));
        float fres = pow(clamp(1.0 - n.z, 0.0, 1.0), 1.55);
        vec3 tint = irid(p.x * 0.35 + p.y * 0.45 + d * 1.55 + tex * 0.22 + t * 0.07 + float(k) * 0.9);
        vec3 fill = mix(vec3(0.20, 0.34, 0.98), tint, 0.52) * (0.50 + 0.48 * diff);
        fill += tint * (0.42 + 0.18 * tex) * exp(-d / 0.055); // светящаяся толща у кромки
        fill *= 0.82 + 0.32 * smoothstep(0.36, 0.0, d);
        float lines = pow(0.5 + 0.5 * sin(d * 68.0 + tex * 3.5 - t * 1.4), 16.0) * (1.0 - u) * 0.36;
        vec3 col = fill
                 + fres * mix(vec3(0.72, 0.92, 1.0), tint, 0.48) * 1.55
                 + spec * vec3(1.0) * 1.35 * focus
                 + lines * mix(vec3(0.82, 0.92, 1.0), tint, 0.5);
        float cover = smoothstep(0.0, mix(0.032, 0.0045, focus), d) * 0.93;
        return vec4(col, cover);
      }

      void main(){
        vec2 p = (vUv - 0.5) * vec2(uAspect, 1.0);
        float t = uTime * 0.15;
        vec3 L = normalize(vec3(-0.4, 0.7, 0.6));
        float nx = p.x / max(uAspect * 0.5, 0.5); // -1..1 по ширине экрана

        // Шёлковая многослойная текстура в глубине (на слабых GPU — 1 октава).
        float silk = uLite > 0.5
          ? vnoise(p * 3.2 + vec2(t * 0.25, -t * 0.18))
          : fbm(p * 2.8 + vec2(t * 0.22, -t * 0.15));
        float fine = uLite > 0.5 ? 0.5 : vnoise(p * 11.0 - vec2(t * 0.35, t * 0.2));

        // База: глубокий бархатный синий с мягким объёмным свечением в центре-справа.
        float lightF = smoothstep(-1.05, 0.75, p.x * 0.65 + p.y * 0.32);
        vec3 baseDark = vec3(0.006, 0.014, 0.12);
        vec3 baseBlue = vec3(0.032, 0.088, 0.56);
        vec3 col = mix(baseDark, baseBlue, lightF);
        // Мягкая текстура глубины в самом фоне (чтобы фон «дышал» и не был плоским).
        col *= 0.86 + 0.28 * silk;
        col += vec3(0.025, 0.07, 0.34) * pow(silk, 2.2) * (0.4 + 0.6 * lightF);

        // --- СЛОЙ 1: дальние атласные волны, начинающиеся прямо из цвета фона ---
        // 1a) Верхняя левая волна (как на референсе за логотипом): тёмно-синий шёлк.
        float fTopL = (p.y - (0.30 - 0.24 * nx + 0.055 * sin(p.x * 2.4 + t * 0.45) + 0.025 * silk));
        col = blendFold(col, fTopL,
          vec3(0.012, 0.035, 0.26), vec3(0.14, 0.32, 0.88),
          0.085, 0.26, 0.11, silk, 0.85 * smoothstep(0.35, -0.55, nx));

        // 1b) Глубокая фоновая волна по центру-справа за желешкой.
        float fMid = (0.04 + 0.18 * sin(p.x * 1.9 - 0.5 + t * 0.38) + 0.06 * silk) - p.y;
        col = blendFold(col, fMid,
          vec3(0.018, 0.052, 0.34), vec3(0.16, 0.38, 0.96),
          0.11, 0.34, 0.14, fine, 0.72 * smoothstep(-0.85, 0.25, nx));

        // 1c) Широкая нижняя левая волна под полем/кнопкой — начинается из тёмного низа,
        //     ловит яркий голубой/лазурный блик на гребне и уходит обратно в тёмно-синий.
        float mobLow = mix(0.28, 1.0, uWide);
        float fBotL = (-0.20 + 0.12 * sin(p.x * 2.1 + 1.45 + t * 0.42) - 0.06 * nx + 0.035 * silk) - p.y;
        col = blendFold(col, fBotL,
          vec3(0.010, 0.028, 0.22), vec3(0.26, 0.68, 1.05),
          0.075, 0.28, 0.13, silk * 0.7 + fine * 0.3, 0.92 * smoothstep(0.45, -0.5, nx) * mobLow);

        // 1d) Нижний тёмный горизонт под карточками (как на референсе в нижней трети)
        //     + мягкий голубой отблеск снизу слева.
        float fFloor = (-0.37 + 0.045 * sin(p.x * 1.6 + 0.4 + t * 0.3) + 0.02 * silk) - p.y;
        col = blendFold(col, fFloor,
          vec3(0.008, 0.018, 0.15), vec3(0.12, 0.28, 0.78),
          0.06, 0.22, 0.09, silk, 0.85 * mobLow);
        col += vec3(0.18, 0.52, 1.05) * 0.34 * exp(-pow((nx + 0.62) / 0.34, 2.0) - pow((p.y + 0.50) / 0.14, 2.0));

        // --- СЛОЙ 2: передний план — объёмные капли жидкого стекла ---
        float right = mix(1.0, smoothstep(-0.32, 0.08, p.x), uWide);
        float mob = mix(mix(0.12, 1.0, smoothstep(-0.02, 0.22, p.y)), 1.0, uWide);
        vec4 g;
        // Мягкая тень под верхней правой каплей для отрыва от фона.
        float dTopR = field(0, p, t);
        col *= 1.0 - 0.32 * exp(-max(-dTopR, 0.0) / 0.085) * step(dTopR, 0.01);
        g = glass(2, p, t, 0.11,  L, 0.55, silk); col = mix(col, g.rgb, g.a * right * mob * 0.48);
        g = glass(0, p, t, 0.095, L, 1.0,  silk); col = mix(col, g.rgb, g.a);
        // Мягкая тень под нижней правой стеклянной волной.
        float dBotR = field(1, p, t);
        col *= 1.0 - 0.35 * exp(-max(-dBotR, 0.0) / 0.09) * step(dBotR, 0.01) * right * mob;
        g = glass(1, p, t, 0.085, L, 0.88, silk); col = mix(col, g.rgb, g.a * right * mob);

        // Боке: редкие мягкие огоньки в глубине.
        for (int i = 0; i < 6; i++) {
          if (uLite > 0.5) break;
          float fi = float(i);
          vec2 c = vec2(hash(vec2(fi, 1.7)) - 0.5, hash(vec2(fi, 9.1)) - 0.5) * vec2(uAspect, 1.0);
          c += 0.03 * vec2(sin(t * 1.3 + fi), cos(t * 1.1 + fi * 2.0));
          float sz = 0.008 + 0.018 * hash(vec2(fi, 4.4));
          col += vec3(0.32, 0.52, 1.0) * 0.15 * smoothstep(sz, sz * 0.3, length(p - c));
        }

        // Под текстом чуть спокойнее — чтобы заголовок читался без усилий.
        col *= mix(mix(0.74, 1.0, smoothstep(-0.5, 0.15, p.y)),
                   mix(0.66, 1.0, smoothstep(-0.95, 0.1, nx)), uWide);
        col *= 1.0 - 0.22 * dot(p, p);                     // мягкая виньетка
        col += (hash(vUv * 1024.0 + uTime) - 0.5) * 0.014; // деликатная фактура зерна против полос
        if (any(isnan(col)) || any(isinf(col))) col = vec3(0.02, 0.05, 0.3);
        gl_FragColor = vec4(max(col, 0.0), 1.0);
      }`,
  })
);
bg.frustumCulled = false;
// Фон рисуется в маленькую текстуру (он плавный — потери не видно) и отдаётся
// сцене как готовая картинка: и экран, и проход преломления стекла берут её,
// а не считают тяжёлый шейдер для каждого пикселя дважды.
const bgScene = new THREE.Scene();
bgScene.add(bg);
const bgCam = new THREE.Camera();
const halfFloatOK = renderer.extensions.has('EXT_color_buffer_float') || renderer.extensions.has('EXT_color_buffer_half_float');
const bgRT = new THREE.WebGLRenderTarget(2, 2, {
  type: halfFloatOK ? THREE.HalfFloatType : THREE.UnsignedByteType, // half float — без полос в тёмных градиентах
  depthBuffer: false, generateMipmaps: false,
  minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
});
scene.background = bgRT.texture;
function renderBg() {
  renderer.setRenderTarget(bgRT);
  renderer.render(bgScene, bgCam);
  renderer.setRenderTarget(null);
}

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
// Геометрию строит buildBody() под уровень качества (ниже, после формы колючек).
let bodyGeo = new THREE.BufferGeometry();
let posAttr, dirs, vBump, vSpike, bodyDetail = 0;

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
// Геометрия под уровень качества. Колючки неподвижны относительно тела —
// их вклад считаем один раз на вершину, а в кадре только «дыхание».
function buildBody(detail) {
  let geo = new THREE.IcosahedronGeometry(1, detail);
  geo.deleteAttribute('normal');
  geo.deleteAttribute('uv');
  geo = mergeVertices(geo);
  posAttr = geo.getAttribute('position');
  posAttr.setUsage(THREE.DynamicDrawUsage);
  dirs = Float32Array.from(posAttr.array); // единичные направления
  vBump = new Float32Array(dirs.length / 3);
  vSpike = new Uint8Array(dirs.length / 3);
  for (let i = 0, j = 0; i < dirs.length; i += 3, j++) {
    const [b, k] = spikeShape(dirs[i], dirs[i + 1], dirs[i + 2]);
    vBump[j] = b; vSpike[j] = k;
  }
  const old = bodyGeo;
  bodyGeo = geo;
  body.geometry = geo;
  sheen.geometry = geo;
  old.dispose();
  bodyDetail = detail;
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
// Создаётся только если уровень её включает; без неё сцена рисуется сразу на
// экран (минус полноэкранный буфер и два копирования).
let composer = null, bloom = null;
function ensureComposer() {
  if (composer) return;
  composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));
  bloom = new UnrealBloomPass(new THREE.Vector2(256, 256), 0.5, 0.35, 0.9);
  composer.addPass(bloom);
  composer.addPass(new OutputPass());
}
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;

// Стекло: с настоящим преломлением или (на слабых) просто полупрозрачное —
// без лишнего прохода рендера, перелив и блики остаются.
function applyGlass(on) {
  bodyMat.transmission = on ? 1 : 0;
  bodyMat.transparent = !on;
  // Без преломления у стекла не должно быть светлого рассеянного цвета (иначе
  // оно молочное): тёмная основа, а образ держат отражения, перелив и блики.
  bodyMat.opacity = on ? 1 : 0.62;
  bodyMat.color.set(on ? 0xc8d8ff : 0x1c2c78);
  bodyMat.envMapIntensity = on ? 1.4 : 1.25;
  bodyMat.depthWrite = on; // прозрачному телу запись глубины даёт артефакты сортировки граней
  bodyMat.needsUpdate = true;
}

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
  const T = TIERS[tier];
  const pr = Math.min(devicePixelRatio || 1, T.dpr) * dynScale;
  renderer.setPixelRatio(pr);
  renderer.setSize(w, h);
  if (composer) {
    composer.setPixelRatio(pr);
    composer.setSize(w, h);
    if (bloom && T.bloomScale < 1) bloom.setSize(w * pr * T.bloomScale, h * pr * T.bloomScale);
  }
  bgRT.setSize(Math.max(64, Math.ceil(w * T.bgScale)), Math.max(64, Math.ceil(h * T.bgScale)));
  bgDirty = true;
  bg.material.uniforms.uAspect.value = aspect;
  bg.material.uniforms.uWide.value = w > 820 ? 1 : 0;
}
let dynScale = 1, bgDirty = true;
function applyTier(n) {
  tier = n;
  const T = TIERS[n];
  document.documentElement.dataset.q = ['low', 'mid', 'high'][n]; // CSS: размытие стекла и т.п.
  applyGlass(T.glass);
  if (T.bloom) ensureComposer();
  if (bodyDetail !== T.detail) buildBody(T.detail);
  bg.material.uniforms.uLite.value = n === 0 ? 1 : 0;
  resize();
}
addEventListener('resize', resize);

// ---------- Кадр ----------
const clock = new THREE.Clock();
const tmp = new THREE.Vector3();
let lastT = 0, introT = -1, frameN = 0;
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
  frameN++;
  if (bgDirty || FREEZE !== null || frameN % TIERS[tier].bgEvery === 0) {
    bg.material.uniforms.uTime.value = now;
    renderBg();
    bgDirty = false;
  }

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
  // Без преломления ореол просвечивает сквозь полупрозрачное тело и делает его
  // молочным — на таком стекле он слабее.
  halo.material.opacity = glow * (0.5 + 0.08 * Math.sin(now * 1.6)) * (TIERS[tier].glass ? 1 : 0.22);
  halo.position.x = jelly.position.x;
  halo.position.y = jelly.position.y;
  halo.scale.setScalar(5.2 * Math.max(0.2, appear) * (1 + (home.s - 1) * place) * (1 + 0.03 * Math.sin(now * 1.6)));
  const useBloom = TIERS[tier].bloom && composer;
  if (useBloom) {
    bloom.strength = 0.2 + 0.3 * glow;
    composer.render();
  } else renderer.render(scene, camera);

  // Сборка интерфейса — после рендера, когда позиция желешки на экране известна.
  if (!assembled && t >= REVEAL + ASM_DELAY) {
    assembled = true;
    // В отладке ?t — сразу всё видно; ?asm — застывший кадр сборки.
    if (num('t') !== null) window.__fx?.revealAll();
    else window.__fx?.assemble(num('asm'));
  }
}

// Цикл: потолок кадров по уровню (и 60 на экранах 120 Гц), 20 кадров, когда
// первый экран прокручен, подстройка качества по реальному времени кадра.
let lastRender = 0, ema = 0, emaN = 0, adaptAt = 0;
// Подстройка только вниз и только по устойчивой медлительности: каждая смена
// пересоздаёт буферы рендера (это рывок), поэтому никаких «качелей» вверх-вниз.
// Мерить начинаем после сборки интерфейса — интро с первой отрисовкой и
// выделением буферов тяжёлое и не показательно.
const ADAPT_FROM = REVEAL + ASM_DELAY + 2.5;
function adapt(ms, nowMs) {
  if (ms > 250 || introT < ADAPT_FROM) { emaN = 0; return; } // фон вкладки / ещё интро
  ema = emaN ? ema * 0.95 + ms * 0.05 : ms;
  emaN++;
  if (emaN < 90 || nowMs < adaptAt) return;        // ~1.5 с устойчивой картины
  const fps = TIERS[tier].fps || 60;
  if (ema <= 1000 / fps * 1.45) return;            // успеваем (с запасом на 30 к/с у vsync)
  if (dynScale > 0.7) dynScale = dynScale > 0.9 ? 0.8 : 0.65;
  else if (tier > 0) { dynScale = 1; applyTier(tier - 1); }
  else return;
  resize();
  adaptAt = nowMs + 3000; emaN = 0;
}
function loop() {
  const nowMs = performance.now();
  const off = scrollY > innerHeight * 1.1;        // желешка уплыла, виден только фон
  const fps = TIERS[tier].fps;
  const interval = off ? 50 : fps ? 1000 / fps * 0.9 : 0; // потолок только у слабого уровня
  const ms = nowMs - lastRender;
  if (ms < interval) return;
  lastRender = nowMs;
  if (!off && ready) adapt(ms, nowMs);
  frame();
}

// ---------- Запуск без подвисаний ----------
// Раньше всё тяжёлое (геометрия, карта отражений и особенно компиляция
// шейдеров стекла — на Windows через ANGLE это сотни миллисекунд) шло одним
// куском в первом кадре, и спидометр замирал на ~90%. Теперь шаги разнесены
// по кадрам, а шейдеры компилируются асинхронно (KHR_parallel_shader_compile):
// браузер делает это в фоне, страница не блокируется.
const nextFrame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
async function warmUp() {
  if (!renderer.compileAsync) return;
  // Материалы постобработки (bloom, вывод) тоже компилируем заранее.
  const mats = new Set();
  const grab = (o) => {
    for (const v of Object.values(o)) {
      if (v && v.isMaterial) mats.add(v);
      else if (Array.isArray(v)) v.forEach((m) => m && m.isMaterial && mats.add(m));
    }
  };
  if (composer) composer.passes.forEach(grab);
  const warm = new THREE.Scene();
  const quad = new THREE.PlaneGeometry(2, 2);
  mats.forEach((m) => { const q = new THREE.Mesh(quad, m); q.frustumCulled = false; warm.add(q); });
  // compileAsync в некоторых браузерах с параллельной компиляцией может не
  // завершиться никогда (внутренняя проверка падает в таймере) — поэтому
  // каждый шаг ограничен по времени: не успел — докомпилируется в первом кадре.
  const limited = (p, ms) => Promise.race([p.catch(() => {}), new Promise((r) => setTimeout(r, ms))]);
  try {
    await limited(renderer.compileAsync(bgScene, bgCam), 1500);
    await nextFrame();
    await limited(renderer.compileAsync(scene, camera), 1500);
    await nextFrame();
    if (mats.size) await limited(renderer.compileAsync(warm, camera), 1500);
  } catch (e) { /* не страшно: докомпилируется в первом кадре */ }
  quad.dispose();
}
async function start() {
  // Что бы ни сломалось в подготовке — цикл всё равно стартует, иначе
  // спидометр навсегда застрянет на 90%.
  try {
    await nextFrame(); buildEnv();
    await nextFrame(); applyTier(tier);
    await nextFrame(); await warmUp();
    await nextFrame();
  } catch (e) {
    console.error('jelly: подготовка сцены', e);
    if (!bodyDetail) try { applyTier(tier); } catch (_) { /* покажем хотя бы фон */ }
  }
  if (FREEZE !== null) {
    window.__j = { renderer, composer, scene, camera, bg, bloom, frame, tier: () => tier };
    nextBlink = Infinity;
    if (Q.has('blink')) blinkStart = FREEZE - BLINK * 0.45;
    frame();
  } else renderer.setAnimationLoop(loop);
}
start();
