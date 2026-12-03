// Which lead threads had their plan started from this page. Only the page whose user pressed Start
// asks the server to run the plan: opening or viewing a thread never does, whatever its history shows.
const requested = new Set();

export const requestPlanStart = leadId => { if (leadId) requested.add(leadId); };
export const cancelPlanStart = leadId => { requested.delete(leadId); };
export const planStartRequested = leadId => requested.has(leadId);
export const resetPlanStarts = () => requested.clear();
