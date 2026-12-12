/* Плёнка на всю страницу: сцена — фон, блоки сайта прокручиваются поверх.
   Таймлайн собирается из разметки: элемент с data-frame «доезжает» свой кадр,
   когда его центр проходит центр экрана. Элемент с data-last (форма заявки)
   получает последний кадр — открытый ноутбук — как только форма въезжает в экран.
   data-pan="final" — наезд с панорамой: герой справа, слева место под текст.
   Когда будет видео — FRAMES меняется на плотную нарезку, логика та же. */
(() => {
  const FINAL = { s: 1.24, ox: 0.0, oy: 0.04 };
  const SECONDS = 14;

  const cv = document.getElementById("film");
  const ctx = cv.getContext("2d");
  const bar = document.getElementById("bar");
  const tc = document.getElementById("tc");
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
  const ease = (t) => t * t * (3 - 2 * t);
  const lerp = (x, y, q) => x + (y - x) * q;

  /* Кадры: грузим один раз на имя. */
  let needsDraw = true;
  const cache = {};
  const img = (name) => {
    if (cache[name]) return cache[name];
    const im = new Image();
    im.decoding = "async";
    im.src = `frames/${name}.webp`;
    im.onload = () => { needsDraw = true; };
    return (cache[name] = im);
  };

  /* Таймлайн из разметки. */
  const anchors = [...document.querySelectorAll("[data-frame]")];
  let KEYS = [];
  let lastPos = 1;
  // Позиция в документе без учёта transform (у блоков есть reveal-сдвиг).
  const docTop = (el) => { let y = 0; for (let n = el; n; n = n.offsetParent) y += n.offsetTop; return y; };
  function buildKeys() {
    const maxScroll = Math.max(1, document.documentElement.scrollHeight - innerHeight);
    KEYS = anchors.map((el) => {
      const pan = el.dataset.pan === "final";
      let pos;
      if (el.id === "top") pos = 0;
      else if (el.hasAttribute("data-last")) pos = Math.min(docTop(el) - innerHeight * 0.12, maxScroll);
      else if (el.dataset.at === "enter") pos = docTop(el) - innerHeight * 0.5;  // верх блока дошёл до середины экрана
      else pos = docTop(el) + el.offsetHeight / 2 - innerHeight / 2;
      return { f: el.dataset.frame, pos: clamp(pos, 0, maxScroll), pan, el, im: img(el.dataset.frame) };
    }).sort((a, b) => a.pos - b.pos);
    for (let i = 1; i < KEYS.length; i++) if (KEYS[i].pos <= KEYS[i - 1].pos) KEYS[i].pos = KEYS[i - 1].pos + 1;
    lastPos = KEYS[KEYS.length - 1].pos;
    needsDraw = true;
  }

  let W = 0, H = 0, dpr = 1;
  function resize() {
    dpr = Math.min(devicePixelRatio || 1, 2);
    W = cv.clientWidth; H = cv.clientHeight;
    cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
    buildKeys();
  }

  const narrow = () => W / H < 1.2;
  const frameOf = (k) => (k.pan && !narrow() ? FINAL : { s: 1, ox: 0.5, oy: 0.5 });
  function coverRect(im, s, ox, oy) {
    const iw = im.naturalWidth || 1664, ih = im.naturalHeight || 936;
    const k = Math.max(W / iw, H / ih) * s;
    const w = iw * k, h = ih * k;
    return { x: (W - w) * ox, y: (H - h) * oy, w, h };
  }
  function draw(im, r, alpha) {
    if (!im.complete || !im.naturalWidth) return false;
    ctx.globalAlpha = alpha;
    ctx.drawImage(im, r.x * dpr, r.y * dpr, r.w * dpr, r.h * dpr);
    ctx.globalAlpha = 1;
    return true;
  }

  /* Свет по сюжету: холодное начало → лампа разгорается на знакомстве → у ноутбука остывает. */
  function grade(p) {
    const cold = 1 - ease(clamp(p / 0.3));
    const warm = ease(clamp((p - 0.38) / 0.16)) * (1 - ease(clamp((p - 0.8) / 0.2)) * 0.6);
    ctx.globalCompositeOperation = "soft-light";
    if (cold > 0) {
      ctx.fillStyle = `rgba(70,140,170,${0.28 * cold})`;
      ctx.fillRect(0, 0, cv.width, cv.height);
    }
    if (warm > 0) {
      const fx = W * (narrow() ? 0.42 : 0.5), fy = H * 0.44;
      const g = ctx.createRadialGradient(fx * dpr, fy * dpr, 0, fx * dpr, fy * dpr, Math.max(W, H) * 0.5 * dpr);
      g.addColorStop(0, `rgba(255,170,80,${0.34 * warm})`);
      g.addColorStop(0.5, `rgba(255,140,60,${0.1 * warm})`);
      g.addColorStop(1, "rgba(255,140,60,0)");
      ctx.fillStyle = g; ctx.fillRect(0, 0, cv.width, cv.height);
    }
    ctx.globalCompositeOperation = "source-over";
  }

  function render(y) {
    ctx.fillStyle = "#07090b";
    ctx.fillRect(0, 0, cv.width, cv.height);
    let i = KEYS.length - 1;
    for (let k = 0; k < KEYS.length - 1; k++) if (y < KEYS[k + 1].pos) { i = k; break; }
    const a = KEYS[i], b = KEYS[i + 1] || a;
    const t = b === a ? 0 : clamp((y - a.pos) / (b.pos - a.pos));
    const fa = frameOf(a), fb = frameOf(b);
    const q = ease(t);
    const same = a.f === b.f;
    const soft = a.pan && b.pan;            // внутри одного плана (кивок, ноутбук) — мягкая склейка
    const push = !same && !soft ? 1 + 0.05 * t : 1;  // разные планы — лёгкий «доезд» камеры
    const s = lerp(fa.s, fb.s, q) * push;
    const ox = lerp(fa.ox, fb.ox, q), oy = lerp(fa.oy, fb.oy, q);
    const k = same ? 0 : ease(clamp((t - (soft ? 0.3 : 0.72)) / (soft ? 0.7 : 0.28)));
    draw(a.im, coverRect(a.im, s, ox, oy), 1);
    if (k > 0) draw(b.im, coverRect(b.im, s * (0.985 + 0.015 * k), ox, oy), k);
    grade(clamp(y / lastPos));
  }

  /* Прокрутка с инерцией: плёнка мягко догоняет страницу. */
  let cur = scrollY;
  const nodKey = () => KEYS.find((k) => k.f === "f07");
  function ui(y) {
    const nk = nodKey();
    document.body.classList.toggle("is-intro", y < innerHeight * 0.5);
    document.body.classList.toggle("is-nod", !!nk && y >= nk.pos - innerHeight * 0.25);
    document.body.classList.toggle("is-form", y >= lastPos - innerHeight * 0.3);
    const sec = clamp(y / lastPos) * SECONDS;
    tc.textContent = `00:${String(Math.floor(sec)).padStart(2, "0")}:${String(Math.floor((sec % 1) * 24)).padStart(2, "0")}`;
    bar.style.transform = `scaleX(${clamp(scrollY / Math.max(1, document.documentElement.scrollHeight - innerHeight))})`;
  }

  let lastY = -1;
  function loop() {
    requestAnimationFrame(loop);
    const target = scrollY;
    cur = reduce ? target : cur + (target - cur) * 0.14;
    if (Math.abs(target - cur) < 0.3) cur = target;
    if (cur !== lastY || needsDraw) {
      render(cur); ui(cur);
      lastY = cur; needsDraw = false;
    }
  }

  addEventListener("resize", resize);
  addEventListener("load", buildKeys);           // шрифты/картинки могли сдвинуть высоты
  if (document.fonts) document.fonts.ready.then(buildKeys);
  resize();
  requestAnimationFrame(loop);

  /* Появление блоков. */
  const io = new IntersectionObserver((es) => {
    for (const e of es) if (e.isIntersecting) { e.target.classList.add("is-in"); io.unobserve(e.target); }
  }, { threshold: 0.15 });
  document.querySelectorAll(".cap, .panel, .hero > *").forEach((el) => { el.classList.add("reveal"); io.observe(el); });

  /* Заявка: пока без сервера — собираем письмо и открываем почтовый клиент. */
  const form = document.getElementById("form");
  const note = document.getElementById("formNote");
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const d = new FormData(form);
    let ok = true;
    for (const name of ["name", "contact"]) {
      const bad = !String(d.get(name) || "").trim();
      form.elements[name].closest(".field").classList.toggle("is-bad", bad);
      if (bad) ok = false;
    }
    if (!ok) { note.textContent = "Заполните имя и контакт — без них не смогу ответить."; return; }
    const types = d.getAll("type").join(", ") || "—";
    const body = `Имя: ${d.get("name")}\nКонтакт: ${d.get("contact")}\nЧто нужно: ${types}\n\n${d.get("msg") || ""}`;
    location.href = `mailto:hello@indigosmart.ru?subject=${encodeURIComponent("Заявка с сайта")}&body=${encodeURIComponent(body)}`;
    form.classList.add("is-sent");
    note.textContent = "Готово — письмо открылось в почте. Отвечу в течение дня.";
  });
})();
