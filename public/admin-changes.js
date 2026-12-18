// Staff portal: changes to a sale (discount, late-payment charge, new plan, refund, move to another unit
// or buyer). Sales staff ask; owners approve. Shown on the deal and, while waiting, on Follow-ups.
import { api, esc, kes, dateTime, toast } from './common.js';
import { promptDialog, confirmDialog } from './ui.js';

const KINDS = {
  discount: 'Discount',
  charge: 'Late-payment charge',
  plan: 'New payment plan',
  refund: 'Refund (already paid out)',
  move_unit: 'Move to another unit',
  move_buyer: 'Move to another buyer',
};
const STATUS = { pending: 'Waiting for an owner', approved: 'Done', rejected: 'Turned down' };

/** The list of changes with approve/turn down for owners. */
export function changeRows(list, { isOwner, showDeal = false }) {
  return list.map((x) => `<tr><td class="small" style="white-space:nowrap">${esc(dateTime(x.created_at))}</td>
    ${showDeal ? `<td><button class="linkish" data-deal="${x.deal_id}">${esc(x.customer)}</button><div class="xs muted">${esc(x.ref)}</div></td>` : ''}
    <td class="small"><b>${esc(KINDS[x.kind] || x.kind)}</b><br>${esc(x.words)}${x.note ? `<div class="xs muted">“${esc(x.note)}”</div>` : ''}</td>
    <td class="small">${esc(x.asked_by)}</td>
    <td class="small"><span class="badge ${x.status === 'pending' ? 'b-warn' : ''}">${esc(STATUS[x.status] || x.status)}</span>${x.decided_by && x.status !== 'pending' ? `<div class="xs muted">${esc(x.decided_by)}${x.reason ? `: ${esc(x.reason)}` : ''}</div>` : ''}</td>
    <td>${x.status === 'pending' && isOwner ? `<button class="btn btn-sm" data-approve="${x.id}">Approve</button> <button class="btn btn-ghost btn-sm" data-reject="${x.id}">Turn down</button>` : ''}</td></tr>`).join('');
}

export function wireDecisions(root, { token, after }) {
  root.querySelectorAll('[data-approve],[data-reject]').forEach((b) => (b.onclick = async () => {
    const approve = Boolean(b.dataset.approve);
    const reason = approve ? '' : await promptDialog({ title: 'Turn down this change?', label: 'Why? The person who asked will see this.', multiline: true, maxLength: 300, confirmLabel: 'Turn down', destructive: true });
    if (reason === null) return;
    try {
      await api(`/api/admin/changes/${b.dataset.approve || b.dataset.reject}/${approve ? 'approve' : 'reject'}`, { method: 'POST', token: token(), body: { reason } });
      toast(approve ? 'Approved and applied' : 'Turned down', 'ok');
      after();
    } catch (e) { toast(e.message, 'error'); }
  }));
}

/** On a deal: the form to ask for a change, and the changes so far. */
export async function changeBox(el, { token, dealId, deal, isOwner, after }) {
  const list = await api(`/api/admin/changes?deal=${dealId}`, { token: token() }).catch(() => []);
  const units = await api(`/api/projects/${deal.project.id}`).then((p) => p.plots.filter((u) => u.status === 'available')).catch(() => []);
  const today = new Date().toISOString().slice(0, 10);
  el.innerHTML = `<details class="msg-send" ${list.some((x) => x.status === 'pending') ? 'open' : ''}><summary>Change this sale${list.length ? ` (${list.length})` : ''}</summary>
    <form class="vstack" style="gap:.5rem;margin-top:.5rem" id="chg">
      <select name="kind" style="width:auto">${Object.entries(KINDS).map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join('')}</select>
      <div class="row" style="gap:.5rem;flex-wrap:wrap" data-for="discount charge refund"><label>Amount (KES)<input name="amount" type="number" min="1"></label></div>
      <div class="row" style="gap:.5rem;flex-wrap:wrap" data-for="charge"><label>Due in (days)<input name="dueInDays" type="number" min="0" max="180" value="14"></label></div>
      <div class="row" style="gap:.5rem;flex-wrap:wrap;align-items:flex-end" data-for="refund"><label>Reference of the refund you paid<input name="receipt" maxlength="60" placeholder="bank or M-Pesa ref"></label>
        <label class="check small"><input type="checkbox" name="cancel" value="1"> Cancel the sale and free the unit</label></div>
      <div class="row" style="gap:.5rem;flex-wrap:wrap" data-for="plan"><label>Months for the balance<input name="months" type="number" min="0" max="120" value="${esc(deal.planMonths ?? 12)}"></label><label>Starting<input name="start" type="date" value="${today}"></label></div>
      <div class="row" style="gap:.5rem;flex-wrap:wrap" data-for="move_unit"><label>Unit<select name="plotId">${units.map((u) => `<option value="${esc(u.id)}" data-price="${u.price}">${esc(u.number)} · ${esc(kes(u.price))}</option>`).join('') || '<option value="">None available in this project</option>'}</select></label>
        <label>Price for this buyer<input name="price" type="number" min="1" value="${esc(deal.price)}"></label></div>
      <div class="row" style="gap:.5rem;flex-wrap:wrap" data-for="move_buyer"><label>Name<input name="name" maxlength="80"></label><label>Phone<input name="phone" inputmode="tel" placeholder="07…"></label><label>Email<input name="email" type="email"></label></div>
      <label>Why (for the record)<input name="note" maxlength="300"></label>
      <div class="row"><button class="btn btn-sm">${isOwner ? 'Make the change' : 'Ask an owner'}</button>
        <span class="xs muted">${isOwner ? 'It applies at once and is logged.' : 'An owner approves it before anything changes.'} Kweli moves no money: pay any refund yourself, then record it.</span></div>
    </form>
    ${list.length ? `<table style="margin-top:.6rem"><tbody>${changeRows(list, { isOwner })}</tbody></table>` : ''}</details>`;
  const f = el.querySelector('#chg');
  const sync = () => el.querySelectorAll('[data-for]').forEach((d) => (d.hidden = !d.dataset.for.split(' ').includes(f.kind.value)));
  f.kind.onchange = sync;
  sync();
  f.onsubmit = async (e) => {
    e.preventDefault();
    const all = Object.fromEntries(new FormData(f));
    const keep = { discount: ['amount'], charge: ['amount', 'dueInDays'], refund: ['amount', 'receipt', 'cancel'], plan: ['months', 'start'], move_unit: ['plotId', 'price'], move_buyer: ['name', 'phone', 'email'] }[all.kind];
    const body = { kind: all.kind, note: all.note, ...Object.fromEntries(keep.map((k) => [k, all[k]])) };
    if (body.cancel && !(await confirmDialog({ title: 'Cancel this sale?', message: 'The unit goes back on sale and no more reminders go to the buyer.', confirmLabel: 'Cancel the sale', cancelLabel: 'Keep it', destructive: true }))) return;
    try {
      const r = await api(`/api/admin/deals/${dealId}/changes`, { method: 'POST', token: token(), body });
      toast(r.status === 'approved' ? 'Changed' : 'Sent to an owner to approve', 'ok');
      after();
    } catch (err) { toast(err.message, 'error'); }
  };
  wireDecisions(el, { token, after });
}
