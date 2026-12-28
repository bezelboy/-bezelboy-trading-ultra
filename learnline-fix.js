// Fix for "learnLine is not defined": makes learnLine visible to market-state.js.
function learnLine(l) {
  if (!l) return "";
  const esc = v => String(v).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const t = l.learnedFrom < l.needed ? `learning, ${l.learnedFrom} of ${l.needed} finished predictions` :
    l.used ? `learned from ${l.learnedFrom} finished predictions: moved ${l.dollars > 0 ? "+" : ""}${l.dollars} dollars (in testing, within $25 went ${l.test.within25Before} to ${l.test.within25After} and within $50 ${l.test.within50Before} to ${l.test.within50After} of ${l.test.tested})` :
    `checked ${l.learnedFrom} finished predictions: moving the price would not have landed more within $25 / $50, so not moved`;
  return `<small><b>Learning:</b> ${esc(t)}</small>`;
}
