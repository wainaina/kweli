// Which part of Kweli this process runs (KWELI_ROLE):
//   web     the website and API, no background jobs (run as many copies as you like)
//   worker  the background jobs (src/jobs.js), plus /health and /ready only
//   all     both in one process (default: a single box, `npm start`, and today's behaviour)
// The embedded database (PGlite) belongs to one process, so without DATABASE_URL the role is always `all`.
export const ROLES = ['web', 'worker', 'all'];

/** { role, note }: the role to run, and why it differs from what was asked (if it does). */
export function resolveRole(env = process.env) {
  const asked = String(env.KWELI_ROLE || '').trim().toLowerCase();
  if (asked && !ROLES.includes(asked)) throw new Error(`KWELI_ROLE=${env.KWELI_ROLE} is not one of ${ROLES.join(', ')}`);
  const role = asked || 'all';
  if (role !== 'all' && !/^postgres(ql)?:\/\//.test(String(env.DATABASE_URL || ''))) {
    return { role: 'all', note: `KWELI_ROLE=${role} needs a Postgres DATABASE_URL; the embedded database runs everything in one process` };
  }
  return { role, note: '' };
}

export const servesWeb = (role) => role === 'web' || role === 'all';
export const runsJobs = (role) => role === 'worker' || role === 'all';
