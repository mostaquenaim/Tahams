/**
 * Rows of an UPDATE/DELETE ... RETURNING run with manager.query().
 *
 * TypeORM's Postgres driver returns [rows, rowCount] for UPDATE and DELETE
 * (plain rows for SELECT/INSERT), so `.length` of the raw result is always
 * 2. Always go through this for UPDATE/DELETE ... RETURNING.
 */
export async function updateReturning(
  m: { query: (sql: string, params?: any[]) => Promise<any> },
  sql: string,
  params?: any[],
): Promise<any[]> {
  const res = await m.query(sql, params);
  if (
    Array.isArray(res) &&
    res.length === 2 &&
    Array.isArray(res[0]) &&
    typeof res[1] === 'number'
  ) {
    return res[0];
  }
  return Array.isArray(res) ? res : [];
}
