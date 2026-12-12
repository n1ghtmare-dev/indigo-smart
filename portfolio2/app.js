/* Портфолио «на природе»: золотая пыль в лучах, лёгкий параллакс фото,
   появление блоков при скролле и плотная шапка после главного экрана. */
(() => {
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;

  /* Шапка становится плотной, когда уходим с главного экрана. */
  const nav = document.querySelector(".nav");
  const onScroll = () => nav.classList.toggle("is-solid", scrollY > innerHeight * 0.6);
  addEventListener("scroll", onScroll, { passive: true });
  onScroll();

  /* Появление при скролле с небольшой лесенкой внутри родителя. */
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      const sibs = [...e.target.parentElement.querySelectorAll(":scope > .reveal")];
      e.target.style.setProperty("--d", `${Math.max(0, sibs.indexOf(e.target)) * 0.09}s`);
      e.target.classList.add("is-in");
      io.unobserve(e.target);
    }
  }, { threshold: 0.15, rootMargin: "0px 0px -6% 0px" });
  document.querySelectorAll(".reveal").forEach((el) => io.observe(el));

  if (reduce) return;

  /* Параллакс фото за курсором и при прокрутке — только transform, без перерисовки. */
  const media = document.getElementById("heroMedia");
  let mx = 0, my = 0, tx = 0, ty = 0;
  addEventListener("pointermove", (e) => {
    mx = (e.clientX / innerWidth - 0.5) * 2;
    my = (e.clientY / innerHeight - 0.5) * 2;
  }, { passive: true });

  /* Золотая пыль в солнечном луче: частицы гуще справа сверху, где источник света. */
  const cv = document.getElementById("dust");
  const ctx = cv.getContext("2d");
  let W = 0, H = 0, dpr = 1, motes = [];
  const resize = () => {
    dpr = Math.min(devicePixelRatio || 1, 2);
    W = cv.clientWidth; H = cv.clientHeight;
    cv.width = W * dpr; cv.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const n = Math.round(Math.min(110, (W * H) / 14000));
    motes = Array.from({ length: n }, spawn);
  };
  function spawn() {
    const x = W * (0.35 + Math.random() * 0.65);
    return {
      x, y: Math.random() * H,
      r: 0.6 + Math.random() * 2.2,
      vx: -0.05 - Math.random() * 0.12,
      vy: -0.04 - Math.random() * 0.1,
      ph: Math.random() * Math.PI * 2,
      sp: 0.004 + Math.random() * 0.01,
    };
  }
  addEventListener("resize", resize);
  resize();

  let visible = true;
  new IntersectionObserver(([e]) => { visible = e.isIntersecting; }).observe(cv);

  const tick = () => {
    requestAnimationFrame(tick);
    if (!visible || document.hidden) return;

    tx += (mx - tx) * 0.04; ty += (my - ty) * 0.04;
    const sy = Math.min(scrollY, innerHeight);
    media.style.transform = `translate3d(${tx * -12}px, ${ty * -8 + sy * 0.18}px, 0)`;

    ctx.clearRect(0, 0, W, H);
    for (const m of motes) {
      m.ph += m.sp;
      m.x += m.vx + Math.sin(m.ph) * 0.15;
      m.y += m.vy + Math.cos(m.ph * 0.7) * 0.08;
      if (m.x < W * 0.25 || m.y < -10) Object.assign(m, spawn(), { y: H + 10 });
      // ярче в правой верхней части — там «солнце»
      const glow = Math.max(0, 1 - Math.hypot(m.x / W - 0.75, m.y / H - 0.2) * 1.3);
      const a = (0.15 + glow * 0.75) * (0.6 + 0.4 * Math.sin(m.ph * 2));
      const g = ctx.createRadialGradient(m.x, m.y, 0, m.x, m.y, m.r * 4);
      g.addColorStop(0, `rgba(255,226,160,${a})`);
      g.addColorStop(1, "rgba(255,210,130,0)");
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(m.x, m.y, m.r * 4, 0, Math.PI * 2);
      ctx.fill();
    }
  };
  requestAnimationFrame(tick);
})();
