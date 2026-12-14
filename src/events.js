// A plain audit trail: what happened to a student, and when.
// The admin panel's per-student timeline is read straight from this table.
export function logEvent(ctx, studentId, type, detail = '') {
  ctx.db.prepare('INSERT INTO events (student_id, at, type, detail) VALUES (?, ?, ?, ?)').run(studentId, ctx.now(), type, detail);
}
