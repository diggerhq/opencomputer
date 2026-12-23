// Campaign and promo labels for billing.checkout_opened and billing.plan_changed.
// A campaign is the signup's utm_campaign (or an explicit short token on the
// checkout). A promo is the offer id. Neither is an email or an amount.

const MAX = 100;

/** A campaign or promo token: trimmed, control characters removed, capped. */
export function cleanToken(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const out = value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, MAX);
  return out || undefined;
}

/** The signup campaign for this user, else the org owner's. Absent when unknown. */
export async function orgCampaign(db: D1Database, orgId: string, userId?: string): Promise<string | undefined> {
  try {
    const id =
      userId ??
      (
        await db
          .prepare("SELECT owner_user_id FROM orgs WHERE id = ?1")
          .bind(orgId)
          .first<{ owner_user_id: string | null }>()
      )?.owner_user_id ??
      undefined;
    if (!id) return undefined;
    const row = await db
      .prepare("SELECT utm_campaign FROM signup_attribution WHERE user_id = ?1")
      .bind(id)
      .first<{ utm_campaign: string | null }>();
    return cleanToken(row?.utm_campaign ?? undefined);
  } catch {
    return undefined;
  }
}

/** The org's pending or active promo, if it has one. */
export async function orgPromo(db: D1Database, orgId: string): Promise<string | undefined> {
  try {
    const row = await db
      .prepare(
        `SELECT promo_id FROM promo_claims
          WHERE org_id = ?1 AND status IN ('pending', 'active')
          ORDER BY claimed_at DESC LIMIT 1`,
      )
      .bind(orgId)
      .first<{ promo_id: string | null }>();
    return cleanToken(row?.promo_id ?? undefined);
  } catch {
    return undefined;
  }
}
