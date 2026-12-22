const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const html = document.documentElement;
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
const wait = ms => new Promise(done => setTimeout(done, calm ? 0 : ms));
const OUT = 'cubic-bezier(.16,1,.3,1)';
// То же условие, что у мобильной раскладки в style.css
const compact = matchMedia('(max-width: 819px), (max-width: 1100px) and (orientation: portrait)');

/* ---------- 3D-сцена: если не загрузилась, остаётся картинка ---------- */
const stops = $$('.stop');
if (html.classList.contains('gl')) {
  const fail = () => html.classList.remove('gl', 'ready');
  Promise.all([import('./scene.js'), document.fonts.load('640 100px Onest', 'Олег Боев')])
    .then(([scene]) => scene.start({
      canvas: $('#scene'), stops, name: $('#name'), finale: $('#contact'),
      slots: { lead: $('.lead'), ask: $('.contact > p'), mail: $('.mail a') },
      compact, lite: compact.matches || matchMedia('(pointer: coarse)').matches,
      onReady: () => html.classList.add('ready'),
      onFail: fail
    }))
    .catch(error => { console.error(error); fail(); });
}

/* ---------- Скролл: тон шапки, текст слоёв, стопка проектов ---------- */
const bar = $('.bar');
const toned = $$('main [data-tone], footer[data-tone]').filter(el => !$('[data-tone]', el));
const layerTexts = $$('.layer > div');
const works = $$('.work');
const inners = works.map(work => $('.in', work));
let queued = false, lastY = scrollY;

function onScroll() {
  queued = false;
  const vh = innerHeight;
  // Проекты лежат друг на друге, поэтому берём последнюю секцию под шапкой
  let tone = 'light';
  for (const el of toned) {
    const r = el.getBoundingClientRect();
    if (r.top <= 38 && r.bottom > 38) tone = el.dataset.tone;
  }
  if (html.classList.contains('gl')) {
    const r = $('.dive').getBoundingClientRect(), middle = r.top + r.height / 2;
    if (middle < vh * .84 && r.bottom > 38) tone = 'dark';
  }
  bar.dataset.tone = tone;
  // При прокрутке вниз шапка уходит, чтобы не спорить со сценой
  if (Math.abs(scrollY - lastY) > 6) {
    bar.classList.toggle('away', scrollY > lastY && scrollY > vh * .3);
    lastY = scrollY;
  }

  if (html.classList.contains('gl') && !calm) {
    const narrow = compact.matches;
    for (const el of layerTexts) {
      const r = el.getBoundingClientRect();
      if (r.bottom < -vh || r.top > vh * 2) continue;
      const middle = (r.top + r.height / 2) / vh;
      const [from, to] = narrow ? [.34, .5] : [.08, .26];
      const seen = Math.min(1, Math.max(0, (middle - from) / (to - from)));
      el.style.opacity = seen;
      el.style.visibility = seen ? 'visible' : 'hidden';
    }
  }

  if (!calm) works.forEach((work, i) => {
    const next = works[i + 1];
    if (!next) return;
    const covered = Math.min(1, Math.max(0, 1 - next.getBoundingClientRect().top / vh));
    inners[i].style.transform = covered && covered < 1 ? `scale(${1 - covered * .07}) translateY(${covered * -3}vh)` : '';
  });
}
const queue = () => { if (!queued) { queued = true; requestAnimationFrame(onScroll); } };
addEventListener('scroll', queue, { passive: true });
addEventListener('resize', queue);
onScroll();

const heights = new ResizeObserver(entries => entries.forEach(({ target }) =>
  target.style.setProperty('--h', `${target.offsetHeight}px`)));
works.forEach(work => heights.observe(work));

// Фокус с клавиатуры не должен уходить под лежащую сверху карточку
$('.works').addEventListener('focusin', event => {
  if (!event.target.matches(':focus-visible')) return;
  const i = works.indexOf(event.target.closest('.work')), next = works[i + 1];
  if (!next || next.getBoundingClientRect().top > innerHeight * .9) return;
  const above = works.slice(0, i).reduce((sum, work) => sum + work.offsetHeight - 1, 0);
  scrollTo({ top: $('.works').offsetTop + $('main').offsetTop + above, behavior: 'instant' });
});

$('#menu').addEventListener('click', event => {
  if (event.target.matches('a') && $('#menu').matches(':popover-open')) $('#menu').hidePopover();
});

/* Сцена проигрывается один раз, когда до неё долистали */
function once(el, run) {
  const seen = new IntersectionObserver(([entry]) => {
    if (!entry.isIntersecting) return;
    seen.disconnect();
    run();
  }, { threshold: .45 });
  seen.observe(el);
}

/* ---------- ScanFlow: граница между бумагой и документом ---------- */
{
  const box = $('[data-demo=scan]'), range = $('input', box);
  let auto = 0;
  const set = value => { range.value = value; box.style.setProperty('--x', `${value}%`); };
  const stop = () => { cancelAnimationFrame(auto); auto = 0; };
  range.addEventListener('input', () => { stop(); set(range.value); });
  range.addEventListener('pointerdown', stop);
  if (!calm) {
    set(0);
    once(box, () => {
      let begin = 0;
      const tick = now => {
        begin ||= now;
        const t = Math.min(1, Math.max(0, (now - begin - 350) / 2400));
        const e = t < .5 ? 4 * t ** 3 : 1 - (2 - 2 * t) ** 3 / 2;
        set(e * 75);
        auto = t < 1 ? requestAnimationFrame(tick) : 0;
      };
      auto = requestAnimationFrame(tick);
    });
  }
}

/* ---------- OrdersFlow: заказ проходит по доске ---------- */
{
  const box = $('[data-demo=orders]'), lanes = $$('ul', box), ticket = $('.ticket', box), button = $('button', box);
  const menu = [
    ['Яндекс Еда', 'Борщ, пампушки', 460], ['Delivery Club', 'Плов, айран', 520],
    ['Яндекс Еда', 'Сырники, капучино', 540], ['Delivery Club', 'Паста с грибами', 490],
    ['Яндекс Еда', 'Том-ям, рис', 610]
  ];
  let number = 2046;
  const card = () => {
    const [service, dish, price] = menu[number++ % menu.length], li = document.createElement('li');
    li.innerHTML = `<b>№ ${number}</b><span>${dish}</span><span>${service}</span>`;
    li.order = { service, dish, price, number };
    return li;
  };
  // Карточки переезжают из старого положения в новое
  function move(change) {
    const cards = $$('li', box), before = new Map(cards.map(el => [el, el.getBoundingClientRect()]));
    change();
    if (calm) return;
    for (const el of $$('li', box)) {
      const a = before.get(el), b = el.getBoundingClientRect();
      if (!a) el.animate([{ opacity: 0, transform: 'translateY(-24px) scale(.9)' }, { opacity: 1, transform: 'none' }], { duration: 600, easing: OUT });
      else if (a.left !== b.left || a.top !== b.top) {
        el.style.zIndex = 2;
        el.animate([{ transform: `translate(${a.left - b.left}px,${a.top - b.top}px)` }, { transform: 'none' }], { duration: 750, easing: OUT })
          .finished.then(() => { el.style.zIndex = ''; }, () => {});
      }
    }
  }
  function print({ service, dish, number: id, price }) {
    ticket.classList.remove('out');
    ticket.innerHTML = `<b>№ ${id}</b><span>${service}</span>${dish.split(', ').map(name => `<span>${name[0].toUpperCase() + name.slice(1)} <i>1×</i></span>`).join('')}<b>Итого <i>${price} ₽</i></b>`;
    void ticket.offsetWidth;
    ticket.classList.add('out');
  }
  const put = (lane, el) => { lanes[lane].prepend(el); if (lanes[lane].children.length > 3) lanes[lane].lastElementChild.remove(); };
  async function order() {
    const el = card();
    move(() => put(0, el));
    await wait(900);
    print(el.order);
    await wait(900);
    if (el.isConnected) move(() => put(1, el));
    await wait(2600);
    if (el.isConnected) move(() => put(2, el));
  }
  lanes[2].append(card()); lanes[2].append(card()); lanes[1].append(card());
  button.addEventListener('click', order);
  once(box, order);
}

/* ---------- Касса: без регистратора оплаты нет ---------- */
{
  const box = $('[data-demo=till]'), pay = $('.pay', box), label = $('span', pay), state = $('.state', box);
  const ready = $('input', box), name = $('.toggle span', box), ticket = $('.ticket', box);
  let run = 0;
  function reset() {
    run++;
    const ok = ready.checked;
    pay.classList.remove('paid');
    pay.setAttribute('aria-disabled', String(!ok));
    label.textContent = ok ? 'Оплатить картой' : 'Оплата недоступна';
    name.textContent = ok ? 'Регистратор готов' : 'Нет чековой ленты';
    state.textContent = ok ? 'Выключите регистратор и попробуйте оплатить.' : 'Касса не может выдать чек, поэтому деньги не спишутся.';
    ticket.classList.remove('out');
  }
  ready.addEventListener('change', reset);
  pay.addEventListener('click', async () => {
    if (!ready.checked) {
      if (!calm) pay.animate([{ translate: 0 }, { translate: '-7px' }, { translate: '6px' }, { translate: '-3px' }, { translate: 0 }], 320);
      return;
    }
    if (pay.classList.contains('paid')) return reset();
    const id = ++run;
    label.textContent = 'Приложите карту';
    state.textContent = 'Терминал ждёт карту…';
    await wait(1300);
    if (id !== run) return;
    pay.classList.add('paid');
    label.textContent = 'Оплачено';
    state.textContent = 'Чек напечатан. Теперь выключите регистратор и попробуйте ещё раз.';
    ticket.classList.add('out');
  });
  reset();
  once(box, () => { if (run === 1) pay.click(); });
}

/* ---------- SmartBook: длина конспекта и вопрос ---------- */
{
  const box = $('[data-demo=book]'), parts = $$('.summary p', box), answers = $$('.quiz button', box), result = $('.quiz span', box);
  const show = level => parts.forEach(p => p.classList.toggle('off', Number(p.dataset.from || 0) > level));
  $('.lengths', box).addEventListener('change', event => show(Number(event.target.value)));
  show(1);
  answers.forEach(button => button.addEventListener('click', () => {
    answers.forEach(item => item.classList.remove('right', 'wrong'));
    const right = 'right' in button.dataset;
    button.classList.add(right ? 'right' : 'wrong');
    result.textContent = right ? 'Верно. Заячий тулуп окупился.' : 'Нет. Подсказка есть уже в минутном конспекте.';
  }));
}

/* ---------- RHelper: ассистент работает на выбранном компьютере ---------- */
{
  const box = $('[data-demo=helper]'), tabs = $$('[role=tab]', box), chat = $('.chat', box);
  const code = widths => `<i>${widths.map(w => `<u style="--w:${w}%"></u>`).join('')}</i>`;
  const talks = [
    ['Сколько места осталось на диске?', 'rh_exec', 'office-pc', 'Get-PSDrive C', 'Used (GB)   Free (GB)\n   182,4        55,1', 'Свободно 55&nbsp;ГБ из&nbsp;237. Могу найти, что занимает больше всего места.'],
    ['Сайт не открывается, перезапусти nginx', 'rh_exec', 'web-server', 'nginx -t && systemctl restart nginx\nsystemctl is-active nginx', 'syntax is ok\nactive', 'Конфигурация в&nbsp;порядке, nginx перезапущен и&nbsp;работает.'],
    ['Глянь, закончилась ли сборка', 'rh_screenshot', 'macbook', '', `<span class="desk" style="display:grid">${code([80, 60, 90, 50, 70])}${code([45, 70, 60, 85, 40, 65, 30])}</span>`, 'Да, сборка прошла. Редактор открыт, ошибок на&nbsp;экране нет.']
  ];
  let run = 0;
  async function talk(i) {
    const id = ++run, [ask, tool, device, command, output, answer] = talks[i];
    chat.replaceChildren();
    const say = (cls, content) => {
      const el = document.createElement('div');
      el.className = cls;
      el.innerHTML = content;
      chat.append(el);
      if (!calm) el.animate([{ opacity: 0, transform: 'translateY(16px)' }, { opacity: 1, transform: 'none' }], { duration: 500, easing: OUT });
      return el;
    };
    say('me', ask);
    await wait(700);
    if (id !== run) return;
    const call = say('call', `<b>${tool} → ${device}</b><span></span>`), line = $('span', call);
    for (let n = 0; n < command.length; n += 2) {
      line.textContent = command.slice(0, n + 2);
      line.style.whiteSpace = 'pre-wrap';
      await wait(28);
      if (id !== run) return;
    }
    await wait(500);
    if (id !== run) return;
    call.insertAdjacentHTML('beforeend', output.startsWith('<') ? output : `<pre>${output}</pre>`);
    await wait(900);
    if (id !== run) return;
    say('it', answer);
  }
  const select = i => {
    tabs.forEach((tab, n) => { tab.setAttribute('aria-selected', String(n === i)); tab.tabIndex = n === i ? 0 : -1; });
    talk(i);
  };
  tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => select(i));
    tab.addEventListener('keydown', event => {
      const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
      if (!step) return;
      const next = (i + step + tabs.length) % tabs.length;
      tabs[next].focus();
      select(next);
    });
  });
  once(box, () => talk(0));
}

/* ---------- Почта ---------- */
{
  const email = $('.mail a'), status = $('.mail [role=status]');
  let timer;
  $('#copy').addEventListener('click', async () => {
    clearTimeout(timer);
    try {
      await navigator.clipboard.writeText(email.textContent.trim());
      status.textContent = 'Почта скопирована';
    } catch {
      getSelection().selectAllChildren(email);
      status.textContent = 'Скопируйте выделенный адрес';
    }
    timer = setTimeout(() => { status.textContent = ''; }, 3000);
  });
}
