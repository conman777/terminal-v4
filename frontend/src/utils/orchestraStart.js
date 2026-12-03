// Which lead threads had their plan started from this page. Only the page whose user pressed Start
// asks the server to run the plan: opening or viewing a thread never does, whatever its history shows.
const requested = new Set();
const starting = new Map();

export const requestPlanStart = leadId => { if (leadId) requested.add(leadId); };
export const cancelPlanStart = leadId => { requested.delete(leadId); };
export const planStartRequested = leadId => requested.has(leadId);
export const resetPlanStarts = () => { requested.clear(); starting.clear(); };

// The one request that starts a lead's plan. Whoever shows the lead while it is in flight (the canvas restarts
// its effects as the thread loads) joins it instead of asking again or reading the lead as not started.
export const planStartInFlight = leadId => starting.has(leadId);
export const joinPlanStart = leadId => starting.get(leadId) || null;
export function startPlanOnce(leadId, perform) {
  const current = starting.get(leadId);
  if (current) return current;
  const started = perform();
  starting.set(leadId, started);
  const done = () => { if (starting.get(leadId) === started) starting.delete(leadId); };
  started.then(done, done);
  return started;
}
