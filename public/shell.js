// The back-office page shell, shared by the staff area and the super-admin.
// Desktop: a menu on the left that folds down to icons (remembered). Phone and tablet: a bar at the
// bottom with the main sections and More, which slides the full menu in over the page.
// Needs in the page: #navtoggle (top Menu button), #sidenav (a <nav>), #scrim and a main #page.
import { esc, icon } from './common.js';

const $ = (id) => document.getElementById(id);
export const narrow = () => matchMedia('(max-width: 900px)').matches;

/**
 * onGo(id) is called when a section is chosen. Returns { build, setCurrent, hide, setDrawer }.
 * build(list, { primary, foot }): list is [{ id, label, icon, short? }]; primary names the ids for the
 * phone bar (at most four; More is added); foot is [{ href, label, icon }] links under the menu.
 */
export function createShell({ onGo, foldKey = 'kweli-nav-folded', barLabel = 'Main sections' }) {
  let opener = null;

  function setDrawer(open) {
    if (open) opener = document.activeElement;
    document.body.classList.toggle('nav-open', open);
    for (const b of [$('navtoggle'), $('navmore')]) b?.setAttribute('aria-expanded', String(open));
    $('scrim').hidden = !open;
    if (open) ($('sidenav').querySelector('[aria-current]') || $('sidenav').querySelector('.nav-item'))?.focus();
    else if (opener?.isConnected && narrow()) opener.focus();
  }

  function go(id) {
    if (document.body.classList.contains('nav-open')) { opener = null; setDrawer(false); }
    onGo(id);
  }

  function setFolded(folded) {
    document.body.classList.toggle('nav-folded', folded);
    const s = $('navfold')?.querySelector('span');
    if (s) s.textContent = folded ? 'Open the menu' : 'Fold the menu';
  }

  function build(list, { primary = [], foot = [] } = {}) {
    // A rebuild (a refresh) closes the menu first, so the new buttons and the page agree on its state.
    if (document.body.classList.contains('nav-open')) { opener = null; setDrawer(false); }
    $('sidenav').innerHTML = `<div class="nav-items">${list.map((x) => `<button class="nav-item" data-nav="${esc(x.id)}" title="${esc(x.label)}">${icon(x.icon, 19)}<span>${esc(x.label)}</span></button>`).join('')}</div>
      <div class="nav-foot">
        ${foot.map((f) => `<a class="nav-item" href="${esc(f.href)}" target="_blank" title="${esc(f.label)}">${icon(f.icon, 19)}<span>${esc(f.label)}</span></a>`).join('')}
        <button class="nav-item nav-fold" id="navfold" title="Fold the menu">${icon('collapse', 19)}<span>Fold the menu</span></button>
      </div>`;
    $('sidenav').querySelectorAll('[data-nav]').forEach((b) => (b.onclick = () => go(b.dataset.nav)));
    $('navfold').onclick = () => {
      const folded = !document.body.classList.contains('nav-folded');
      setFolded(folded);
      localStorage.setItem(foldKey, folded ? '1' : '');
    };
    setFolded(Boolean(localStorage.getItem(foldKey)));

    $('tabbar')?.remove();
    const bar = list.filter((x) => primary.includes(x.id));
    if (bar.length) {
      const nav = document.createElement('nav');
      nav.id = 'tabbar';
      nav.className = 'tabbar';
      nav.setAttribute('aria-label', barLabel);
      nav.innerHTML = bar.map((x) => `<button class="tabbar-item" data-nav="${esc(x.id)}">${icon(x.icon, 22)}<span>${esc(x.short || x.label)}</span></button>`).join('')
        + `<button class="tabbar-item" id="navmore" aria-controls="sidenav" aria-expanded="false">${icon('menu', 22)}<span>More</span></button>`;
      nav.querySelectorAll('[data-nav]').forEach((b) => (b.onclick = () => go(b.dataset.nav)));
      nav.querySelector('#navmore').onclick = () => setDrawer(!document.body.classList.contains('nav-open'));
      document.body.append(nav);
    }
    document.body.classList.toggle('has-tabbar', bar.length > 0);
    $('sidenav').hidden = false;
    $('navtoggle').hidden = false;
    document.body.classList.add('has-nav');
  }

  function setCurrent(id) {
    document.querySelectorAll('#sidenav [data-nav], #tabbar [data-nav]').forEach((b) => {
      if (b.dataset.nav === id) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    });
    // A section only in the menu: More shows it is where you are.
    const more = $('navmore');
    if (more) {
      if (id && !document.querySelector(`#tabbar [data-nav="${CSS.escape(id)}"]`)) more.setAttribute('aria-current', 'page');
      else more.removeAttribute('aria-current');
    }
  }

  function hide() {
    $('sidenav').hidden = true;
    $('navtoggle').hidden = true;
    $('tabbar')?.remove();
    document.body.classList.remove('has-nav', 'has-tabbar');
    if (document.body.classList.contains('nav-open')) setDrawer(false);
  }

  $('navtoggle').onclick = () => {
    if (narrow()) setDrawer(!document.body.classList.contains('nav-open'));
    else $('navfold')?.click();
  };
  $('scrim').onclick = () => setDrawer(false);
  // Crossing the phone/desktop line closes a menu that was open as a drawer.
  matchMedia('(max-width: 900px)').addEventListener('change', () => {
    if (document.body.classList.contains('nav-open')) { opener = null; setDrawer(false); }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && document.body.classList.contains('nav-open') && !document.querySelector('dialog[open]')) setDrawer(false);
  });

  return { build, setCurrent, hide, setDrawer };
}
