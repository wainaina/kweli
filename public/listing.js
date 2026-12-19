// A listing page (/p/…): remembers the ad it came from and books site visits. Kept tiny so it opens fast.
import { remember, cameFrom } from './campaign.js';

remember();

const form = document.getElementById('visitform');
if (form) {
  const days = form.dataset.days ? form.dataset.days.split(',').map(Number) : [1, 2, 3, 4, 5, 6];
  const dateInput = form.elements.date;
  // The next day visits run on.
  const d = new Date();
  for (let i = 1; i < 14; i++) {
    d.setDate(d.getDate() + 1);
    if (days.includes(d.getDay())) break;
  }
  const iso = (x) => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
  dateInput.min = iso(new Date(Date.now() + 864e5));
  dateInput.value = iso(d);
  const msg = document.getElementById('visitmsg');
  form.onsubmit = async (e) => {
    e.preventDefault();
    const btn = form.querySelector('button');
    const f = Object.fromEntries(new FormData(form));
    btn.disabled = true;
    msg.className = 'l-msg';
    msg.textContent = 'Booking…';
    try {
      const res = await fetch('/api/site-visits', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...f, projectId: form.dataset.project, plotId: form.dataset.plot || undefined, campaign: cameFrom() }),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(out.error || 'That did not work. Please try again.');
      form.querySelectorAll('label, button').forEach((x) => (x.hidden = true));
      msg.className = 'l-msg l-ok';
      msg.textContent = `Booked for ${out.date}, pickup: ${out.pickup}. Your reference is ${out.ref}. We will call you to confirm.`;
    } catch (err) {
      msg.className = 'l-msg l-bad';
      msg.textContent = err.message;
      btn.disabled = false;
    }
  };
}

const ask = document.getElementById('askform');
if (ask) {
  const msg = document.getElementById('askmsg');
  ask.onsubmit = async (e) => {
    e.preventDefault();
    const btn = ask.querySelector('button');
    btn.disabled = true;
    msg.className = 'l-msg';
    msg.textContent = 'Sending…';
    try {
      const res = await fetch('/api/enquiries', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...Object.fromEntries(new FormData(ask)), projectId: ask.dataset.project, plotId: ask.dataset.plot || undefined, campaign: cameFrom() }),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(out.error || 'That did not work. Please try again.');
      ask.querySelectorAll('label, button').forEach((x) => (x.style.display = 'none'));
      msg.className = 'l-msg l-ok';
      msg.textContent = 'Thank you. We will call you back shortly.';
    } catch (err) {
      msg.className = 'l-msg l-bad';
      msg.textContent = err.message;
      btn.disabled = false;
    }
  };
}

// The floating actions show once the page's own buttons have scrolled away, and step aside at the booking form.
const float = document.querySelector('.l-float');
const actions = document.querySelector('.l-actions');
const visit = document.getElementById('visit');
if (float && actions && 'IntersectionObserver' in window) {
  const seen = new Map();
  const sync = () => {
    const a = seen.get(actions), v = seen.get(visit);
    float.hidden = !a || a.isIntersecting || a.boundingClientRect.top > 0 || Boolean(v?.isIntersecting);
  };
  const watch = (el, rootMargin) => new IntersectionObserver((es) => { es.forEach((e) => seen.set(e.target, e)); sync(); }, { rootMargin }).observe(el);
  watch(actions, '0px');
  // The booking form counts as reached once it fills the upper part of the screen, not when its edge first peeks in.
  if (visit) watch(visit, '0px 0px -45% 0px');
}

// A tap on WhatsApp is counted once per page view, whichever of the two buttons (the page's own or the bar's)
// it was: one visitor's interest, not two. Only the kind of tap, the project and the ad tag are sent; no
// name, number or address, and nothing goes in a URL. sendBeacon still delivers as WhatsApp opens.
const counted = new Set();
document.addEventListener('click', (e) => {
  const a = e.target.closest?.('[data-track]');
  const kind = a?.dataset.track;
  const projectId = document.querySelector('form[data-project]')?.dataset.project;
  if (!kind || !projectId || counted.has(kind)) return;
  counted.add(kind);
  const body = JSON.stringify({ kind, projectId, campaign: cameFrom() });
  const blob = new Blob([body], { type: 'application/json' });
  if (!navigator.sendBeacon?.('/api/clicks', blob)) {
    fetch('/api/clicks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(() => {});
  }
});

// Going on to the 3D site keeps the visitor's tab, so the ad stays with them (sessionStorage is per tab).
