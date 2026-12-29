// Values used when the app sends none, and the codes of drafted clauses.
export const DEFAULT_CATEGORIES = ["Commercial", "Liability", "Term", "Privacy", "Confidentiality", "Intellectual property", "Warranty", "Assignment", "Employment", "Delivery", "General"];
export const RISKS = ["low", "medium", "high"];

const CODE_PREFIX = { Commercial: "COM", Liability: "LIAB", Term: "TERM", Privacy: "PRIV", Confidentiality: "CONF", "Intellectual property": "IP", Warranty: "WARR", Assignment: "ASSN", Employment: "EMP", Delivery: "DEL", General: "GEN" };
export function assignCodes(clauses) {
  const n = {};
  for (const c of clauses) {
    const p = CODE_PREFIX[c.category] || c.category.replace(/[^A-Za-z]/g, "").slice(0, 4).toUpperCase() || "GEN";
    n[p] = (n[p] || 0) + 1;
    c.clauseCode = `${p}-${String(n[p]).padStart(2, "0")}`;
  }
}
