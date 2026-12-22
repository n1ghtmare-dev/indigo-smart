// Живая волна на первом экране; пока она не готова или не поддерживается, видна картинка
const drawing = document.querySelector('.drawing');
if (!matchMedia('(prefers-reduced-motion: reduce)').matches && !navigator.connection?.saveData &&
    document.createElement('canvas').getContext('webgl2')) {
  import('./wave.js').then(({ start }) => start({
    box: drawing,
    onReady: () => drawing.classList.add('live'),
    onFail: () => drawing.classList.remove('live')
  })).catch(console.error);
}

const menu = document.querySelector('#menu');
const toggle = document.querySelector('.toggle');

function showMenu(open) {
  toggle.setAttribute('aria-expanded', String(open));
  menu.classList.toggle('open', open);
}

toggle.addEventListener('click', () => showMenu(!menu.classList.contains('open')));
document.addEventListener('click', event => {
  if (!toggle.contains(event.target)) showMenu(false);
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && menu.classList.contains('open')) {
    showMenu(false);
    toggle.focus();
  }
});

const projects = document.querySelector('.projects');
const layouts = document.querySelectorAll('[data-layout]');
layouts.forEach(button => button.addEventListener('click', () => {
  projects.dataset.mode = button.dataset.layout;
  layouts.forEach(item => item.setAttribute('aria-pressed', String(item === button)));
}));

const dialog = document.querySelector('dialog');
projects.addEventListener('click', event => {
  const button = event.target.closest('.cover');
  if (!button) return;
  const project = button.closest('article');
  dialog.className = project.className;
  dialog.querySelector('h2').textContent = button.querySelector('strong').textContent;
  dialog.querySelector('#story').replaceChildren(project.querySelector('template').content.cloneNode(true));
  dialog.showModal();
  dialog.scrollTop = 0;
});
dialog.querySelector('.close').addEventListener('click', () => dialog.close());
dialog.addEventListener('click', event => {
  if (event.target !== dialog) return;
  const rect = dialog.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right ||
      event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
});

const copy = document.querySelector('#copy');
const email = document.querySelector('.contact a');
const statusText = document.querySelector('[role=status]');
let resetMessage;
copy.addEventListener('click', async () => {
  clearTimeout(resetMessage);
  try {
    await navigator.clipboard.writeText(email.textContent.trim());
    statusText.textContent = 'Почта скопирована';
  } catch {
    const range = document.createRange();
    range.selectNodeContents(email.firstChild);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
    statusText.textContent = 'Скопируйте выделенный адрес';
  }
  resetMessage = setTimeout(() => { statusText.textContent = ''; }, 3000);
});
