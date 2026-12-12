// Page shell for the Clik sandbox simulator. Plainly marked as a local simulator, so nobody takes it for Clik.
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function page(title, body, { cobrand = '', wide = false } = {}) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${cobrand ? `${esc(cobrand)} on Clik — ` : ''}${title.replace(/<[^>]+>/g, '')} · Clik sandbox</title>
<style>
  :root { --ink: #10231c; --muted: #5d6f68; --line: #dfe7e3; --brand: #0e7a55; --bg: #f4f7f5; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--ink); background: var(--bg); }
  .sandbox { background: #fff4d6; color: #6b4b00; font-size: 12.5px; text-align: center; padding: .35rem; border-bottom: 1px solid #f0dca4; }
  header { display: flex; align-items: center; gap: .6rem; padding: .8rem 1.2rem; background: #fff; border-bottom: 1px solid var(--line); }
  header .mark { width: 32px; height: 32px; border-radius: 9px; background: var(--brand); color: #fff; display: grid; place-items: center; font-weight: 800; }
  header .on { color: var(--muted); font-weight: 500; }
  main { max-width: ${wide ? '1200px' : '560px'}; margin: 1.6rem auto; padding: 0 1rem; }
  h1 { font-size: 1.45rem; margin: 0 0 .8rem; } h2 { font-size: 1.15rem; margin: .2rem 0; } h3 { margin: 1.4rem 0 .5rem; }
  .muted { color: var(--muted); font-size: .88em; }
  .card { background: #fff; border: 1px solid var(--line); border-radius: 14px; padding: 1rem 1.1rem; margin: .8rem 0; }
  .btn { background: var(--brand); color: #fff; border: 0; border-radius: 10px; padding: .6rem 1rem; font: inherit; font-weight: 650; cursor: pointer; }
  .btn.ghost { background: transparent; color: var(--ink); border: 1px solid var(--line); }
  .btn.sm { padding: .25rem .5rem; font-size: 12px; border-radius: 7px; }
  .row { display: flex; gap: .5rem; align-items: center; flex-wrap: wrap; } .stack { display: grid; gap: .6rem; }
  .people { display: grid; gap: .5rem; }
  .person { text-align: left; background: #fff; border: 1px solid var(--line); border-radius: 12px; padding: .7rem .9rem; font: inherit; cursor: pointer; display: grid; }
  .person:hover, .person:focus-visible { border-color: var(--brand); outline: 2px solid color-mix(in srgb, var(--brand) 25%, transparent); }
  .person span { color: var(--muted); font-size: .85em; }
  .sim-only { border: 1.5px dashed #c9922e; background: #fff8ec; border-radius: 14px; padding: .7rem .8rem .8rem; }
  .sim-note { margin: 0 0 .6rem; color: #8a5a12; font-size: .86em; font-weight: 600; }
  label { display: grid; gap: .2rem; font-size: .9em; } input { font: inherit; padding: .5rem .6rem; border: 1px solid var(--line); border-radius: 9px; }
  table { width: 100%; border-collapse: collapse; background: #fff; border: 1px solid var(--line); border-radius: 12px; overflow: hidden; font-size: 13.5px; }
  th, td { text-align: left; padding: .5rem .6rem; border-bottom: 1px solid var(--line); vertical-align: top; }
  .acts { display: flex; flex-wrap: wrap; gap: .25rem; } .acts form { margin: 0; }
  .pill { display: inline-block; border-radius: 99px; padding: 0 .45rem; font-size: 11.5px; background: #eef2f0; color: var(--muted); }
  .pill.open { background: #fff1c9; color: #7a5200; } .pill.complete { background: #d9f2e6; color: #0b5c3f; }
  .stages li.complete { color: #0b5c3f; } .stages li.open { font-weight: 700; }
  .scopes li { margin: .2rem 0; }
  .chat { display: grid; gap: .4rem; margin: .5rem 0; } .msg { background: #fff; border: 1px solid var(--line); border-radius: 12px; padding: .5rem .7rem; max-width: 85%; }
  .msg.customer { justify-self: end; background: #e8f5ef; }
</style></head><body>
<div class="sandbox">Clik sandbox: a local simulator for development and demos. Test data only; no money moves.</div>
<header><div class="mark">C</div><div>${cobrand ? `<b>${esc(cobrand)}</b> <span class="on">on Clik</span>` : '<b>Clik</b> <span class="on">sandbox</span>'}</div></header>
<main><h1>${title}</h1>${body}</main></body></html>`;
}
