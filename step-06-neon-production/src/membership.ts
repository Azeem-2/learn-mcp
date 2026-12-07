export type Role = "admin" | "member";
export type Membership = { orgId: string; role: Role };

// Unknown or combined roles get the fewest rights.
function toRole(value: string): Role {
  return value === "admin" ? "admin" : "member";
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
