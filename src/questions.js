// Stage 5 decision model: plain, auditable rules.
//
// The tree is an ordered list of questions. Each question may carry `showIf`
// conditions, e.g. { q: 'exam_prep', in: ['yes'] }. The next question is the
// first unanswered one whose conditions all hold for the answers so far.
//
// Why this never shows a contradicting question: a condition can only look at
// an EARLIER question (checked when the tree is saved), and a condition on an
// unanswered question counts as false. So a question appears only when the
// student's own answers ask for it. Content cards use the same rules.

export function conditionsMet(conditions = [], answers = {}) {
  return conditions.every((c) => {
    const answer = answers[c.q];
    if (answer === undefined) return false;
    if (c.in) return c.in.includes(answer);
    if (c.notIn) return !c.notIn.includes(answer);
    return false;
  });
}

export function nextQuestion(tree, answers = {}) {
  return tree.questions.find((q) => answers[q.id] === undefined && conditionsMet(q.showIf, answers)) ?? null;
}

export function eligibleContent(tree, answers = {}) {
  return (tree.content ?? []).filter((c) => conditionsMet(c.showIf, answers));
}

// Checked when an admin saves the tree, so a broken tree can never reach students.
export function validateTree(tree) {
  const errors = [];
  if (!tree || !Array.isArray(tree.questions) || tree.questions.length === 0) {
    return ['needs a non-empty "questions" list'];
  }
  const seen = new Map(); // id -> allowed option values, only for questions already seen
  const checkConds = (conds, where) => {
    if (conds === undefined) return;
    if (!Array.isArray(conds)) return errors.push(`${where}: showIf must be a list`);
    for (const c of conds) {
      if (!seen.has(c.q)) {
        errors.push(`${where}: showIf refers to "${c.q}", which is not an earlier question`);
        continue;
      }
      const values = c.in ?? c.notIn;
      if (!Array.isArray(values) || values.length === 0) {
        errors.push(`${where}: condition on "${c.q}" needs "in" or "notIn" with at least one value`);
        continue;
      }
      for (const v of values) {
        if (!seen.get(c.q).includes(v)) errors.push(`${where}: "${v}" is not an option of "${c.q}"`);
      }
    }
  };
  for (const q of tree.questions) {
    const where = `question "${q.id}"`;
    if (!q.id || typeof q.id !== 'string') errors.push('every question needs an id');
    if (seen.has(q.id)) errors.push(`${where}: id is used twice`);
    if (!q.text) errors.push(`${where}: missing text`);
    if (!Array.isArray(q.options) || q.options.length < 2) errors.push(`${where}: needs at least 2 options`);
    checkConds(q.showIf, where);
    seen.set(q.id, (q.options ?? []).map((o) => o.value));
  }
  for (const c of tree.content ?? []) checkConds(c.showIf, `content "${c.id}"`);
  return errors;
}
