import { sql } from 'drizzle-orm';
import { db } from '../config/database';
import { ConflictError, NotFoundError, ValidationError } from '../utils/errors';

// 0030: district values from before the official list that matched none of the 30 districts were kept
// as they were and listed in location_reviews. An admin resolves each one:
//   set_district  the facility or organization gets a district from the list in place of the old value
//   remove        the old value is cleared (district) or taken off the delivery areas (delivery_districts)
//   keep          the value stays as it is; the review is closed
// A value that was already changed elsewhere is not touched; the review is just closed.

export type LocationReviewAction = 'set_district' | 'remove' | 'keep';
export type LocationReviewDecision = { action: LocationReviewAction; district?: string };

type ReviewRow = { review_id: string; table_name: string; row_id: string; column_name: string; old_value: string; resolved_at: string | null };

const rowsOf = <T>(result: unknown): T[] => ((result as { rows?: T[] })?.rows ?? (Array.isArray(result) ? (result as T[]) : []));

export async function resolveLocationReview(reviewId: string, decision: LocationReviewDecision) {
  if (decision.action === 'set_district' && !decision.district) throw new ValidationError('Choose a district');
  return db.transaction(async (tx) => {
    const [review] = rowsOf<ReviewRow>(await tx.execute(sql`SELECT * FROM location_reviews WHERE review_id = ${reviewId} FOR UPDATE`));
    if (!review) throw new NotFoundError('Location review not found');
    if (review.resolved_at) throw new ConflictError('This location review is already resolved');

    const target = review.table_name === 'facilities' ? 'facilities' : review.table_name === 'organizations' ? 'organizations' : null;
    const column = review.column_name;
    if (!target || (column !== 'district' && !(column === 'delivery_districts' && target === 'facilities'))) {
      throw new ValidationError('This review cannot be changed here');
    }
    const next = decision.action === 'set_district' ? decision.district! : null;
    let changed = false;

    if (decision.action !== 'keep') {
      if (column === 'district') {
        const updated = target === 'facilities'
          ? await tx.execute(sql`UPDATE facilities SET district = ${next}, updated_at = now() WHERE facility_id = ${review.row_id} AND district = ${review.old_value} RETURNING facility_id`)
          : await tx.execute(sql`UPDATE organizations SET district = ${next}, updated_at = now() WHERE organization_id = ${review.row_id} AND district = ${review.old_value} RETURNING organization_id`);
        changed = rowsOf(updated).length > 0;
      } else {
        // Delivery areas: the old name is replaced by the chosen district (once) or taken off.
        const updated = await tx.execute(sql`
          UPDATE facilities f SET delivery_districts = (
            SELECT coalesce(jsonb_agg(DISTINCT v), '[]'::jsonb) FROM (
              SELECT CASE WHEN e.value = ${review.old_value} THEN ${next}::text ELSE e.value END AS v
              FROM jsonb_array_elements_text(f.delivery_districts) e) s
            WHERE v IS NOT NULL), updated_at = now()
          WHERE f.facility_id = ${review.row_id} AND jsonb_typeof(f.delivery_districts) = 'array' AND f.delivery_districts ? ${review.old_value}
          RETURNING f.facility_id`);
        changed = rowsOf(updated).length > 0;
      }
    }

    const [resolved] = rowsOf<{ resolved_at: string }>(await tx.execute(sql`UPDATE location_reviews SET resolved_at = now() WHERE review_id = ${reviewId} RETURNING resolved_at`));
    return {
      reviewId,
      action: decision.action,
      tableName: review.table_name,
      rowId: review.row_id,
      columnName: column,
      oldValue: review.old_value,
      newValue: decision.action === 'keep' ? review.old_value : next,
      changed,
      resolvedAt: resolved?.resolved_at ?? null,
    };
  });
}
