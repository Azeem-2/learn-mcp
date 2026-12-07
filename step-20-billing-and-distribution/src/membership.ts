export type Role = "admin" | "member";
export type Membership = { orgId: string; role: Role };

// Unknown or combined roles get the fewest rights. Better Auth's organization plugin uses "owner" or "admin".
function toRole(value: string): Role {
  return value === "admin" || value === "owner" ? "admin" : "member";
}

// Always read from D1, never from a token: a removal or demotion takes effect on the next call.
export async function findMembership(db: D1Database, userId: string, orgId: unknown): Promise<Membership | null> {
  if (typeof orgId !== "string") return null;
  const row = await db.prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?")
    .bind(userId, orgId).first<{ role: string }>();
  return row && { orgId, role: toRole(row.role) };
}

export async function firstCompanyOf(db: D1Database, userId: string) {
  return db.prepare("SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt, id LIMIT 1")
    .bind(userId).first<string>("organizationId");
}

// The company's ID comes from the user's, so this runs once per user however often they sign in.
// The second statement adds the membership only if the first one created the company. Someone
// removed from their own personal company is therefore not let back in by signing in again.
export async function createPersonalCompany(db: D1Database, userId: string) {
  const orgId = `personal-${userId}`;
  const now = new Date().toISOString();
  await db.batch([
    db.prepare(`INSERT OR IGNORE INTO organization (id, name, slug, createdAt)
      SELECT ?1, name || '''s company', ?1, ?2 FROM user WHERE id = ?3`).bind(orgId, now, userId),
    db.prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt)
      SELECT ?1, ?1, ?2, 'admin', ?3 WHERE changes() > 0`).bind(orgId, userId, now),
  ]);
}

export type CompanyMember = { userId: string; name: string; email: string; role: Role };

export async function listMembers(db: D1Database, orgId: string): Promise<CompanyMember[]> {
  const { results } = await db.prepare(`SELECT user.id AS userId, user.name, user.email, member.role
    FROM member JOIN user ON user.id = member.userId
    WHERE member.organizationId = ? ORDER BY user.name, user.id LIMIT 100`)
    .bind(orgId).all<{ userId: string; name: string; email: string; role: string }>();
  return results.map((row) => ({ ...row, role: toRole(row.role) }));
}

export async function listCompanies(db: D1Database, userId: string) {
  const { results } = await db.prepare(`SELECT organization.id, organization.name, member.role
    FROM member JOIN organization ON organization.id = member.organizationId WHERE member.userId = ? ORDER BY organization.name LIMIT 50`)
    .bind(userId).all<{ id: string; name: string; role: string }>();
  return results.map((row) => ({ ...row, role: toRole(row.role) }));
}

// Clears the way for a new invitation. False when the person is already a member or 100 are waiting.
export async function canInvite(db: D1Database, orgId: string, email: string) {
  await db.prepare("DELETE FROM invitation WHERE organizationId = ? AND (email = ? OR expiresAt < ?)").bind(orgId, email, new Date().toISOString()).run();
  const row = await db.prepare(`SELECT (SELECT count(*) FROM invitation WHERE organizationId = ?1 AND status = 'pending') < 100
    AND NOT EXISTS (SELECT 1 FROM member JOIN user ON user.id = member.userId WHERE organizationId = ?1 AND email = ?2) AS ok`).bind(orgId, email).first<{ ok: number }>();
  return row?.ok === 1;
}

// One statement, so two admins removing each other can't leave a company without an admin.
export async function removeMember(db: D1Database, orgId: string, email: string) {
  const { meta } = await db.prepare(`DELETE FROM member WHERE organizationId = ?1
    AND userId = (SELECT id FROM user WHERE email = ?2)
    AND (role <> 'admin' OR (SELECT count(*) FROM member WHERE organizationId = ?1 AND role = 'admin') > 1)`).bind(orgId, email).run();
  return meta.changes > 0;
}
