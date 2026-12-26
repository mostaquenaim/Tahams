import { allRoutes } from './route-inventory';
import { isPermission, OWNER_ONLY_PERMISSIONS, P } from './permissions';

// Every HTTP route of every controller must declare an access policy
// (deny-by-default is enforced at runtime by AccessPolicyGuard; this makes a
// missing one fail CI instead of 403-ing in production). The controller list
// lives in route-inventory.ts.

const POLICIES = [
  'public',
  'authenticated',
  'staff',
  'permissions',
  'any-permission',
  'self-guarded',
];

const ALL_ROUTES = allRoutes();
const byKey = (key: string) => {
  const r = ALL_ROUTES.find((x) => x.key === key);
  if (!r) throw new Error(`route not found: ${key}`);
  return r;
};

describe('route access policies', () => {
  it('finds the routes (sanity check)', () => {
    expect(ALL_ROUTES.length).toBeGreaterThan(100);
  });

  it('every route declares a known access policy', () => {
    const missing = ALL_ROUTES.filter(
      (r) => !POLICIES.includes(r.policy as string),
    ).map((r) => `${r.id} -> ${r.policy}`);
    expect(missing).toEqual([]);
  });

  it('no route still uses the removed legacy @Roles decorator', () => {
    expect(ALL_ROUTES.filter((r) => r.legacyRoles).map((r) => r.id)).toEqual(
      [],
    );
  });

  it('@SelfGuarded routes really have a guard', () => {
    const unguarded = ALL_ROUTES.filter(
      (r) => r.policy === 'self-guarded' && r.guards.length === 0,
    ).map((r) => r.id);
    expect(unguarded).toEqual([]);
  });

  it('only @SelfGuarded routes carry their own guards', () => {
    // anything else is authenticated by the global AccessPolicyGuard; an
    // extra route guard there means the policy is mislabelled
    const odd = ALL_ROUTES.filter(
      (r) => r.policy !== 'self-guarded' && r.guards.length > 0,
    ).map((r) => r.id);
    expect(odd).toEqual([]);
  });

  it('permission policies only use real permission keys', () => {
    const bad = ALL_ROUTES.filter(
      (r) =>
        (r.policy === 'permissions' || r.policy === 'any-permission') &&
        (!r.permissions?.length || !r.permissions.every(isPermission)),
    ).map((r) => r.id);
    expect(bad).toEqual([]);
  });

  it('owner-only permissions are a subset of the catalog', () => {
    expect(OWNER_ONLY_PERMISSIONS.every(isPermission)).toBe(true);
  });

  // Spot checks on the riskiest routes, so a wrong edit to the mapping is
  // caught here rather than in production.
  it.each([
    ['POST /admin/create', P.STAFF_MANAGE],
    ['POST /admin/create-role', P.ROLES_MANAGE],
    ['PATCH /admin/update-role/:id', P.ROLES_MANAGE],
    ['DELETE /admin/delete-role/:id', P.ROLES_MANAGE],
    ['DELETE /admin/delete-product/:id', P.PRODUCTS_DELETE],
    ['DELETE /admin/delete-category/:id', P.CATALOG_DELETE],
    ['PUT /admin/delete-history/:id', P.ORDERS_DELETE],
    ['PATCH /admin/update-buying-history-status-by-token/:token', P.ORDERS_UPDATE_STATUS],
    ['POST /admin/customer-delivery-history', P.ORDERS_VIEW],
    ['GET /admin/customer-delivery-history/saved', P.ORDERS_VIEW],
    ['GET /admin/get-all-users', P.CUSTOMERS_VIEW],
    ['GET /admin/admin-all-carts', P.CUSTOMERS_VIEW],
    ['PUT /admin/sync-sales-count', P.SYSTEM_SYNC],
    ['PUT /admin/update-discount', P.PRICING_DISCOUNT],
    ['GET /admin/update-discount/preview', P.PRICING_DISCOUNT],
    ['POST /admin/staff', P.STAFF_MANAGE],
    ['POST /admin/staff/promote', P.STAFF_MANAGE],
    ['PATCH /admin/staff/:id', P.STAFF_MANAGE],
    ['DELETE /admin/staff/:id', P.STAFF_MANAGE],
    ['POST /admin/staff/:id/password', P.STAFF_MANAGE],
    ['GET /admin/staff', P.STAFF_VIEW],
    ['POST /admin/roles', P.ROLES_MANAGE],
    ['PATCH /admin/roles/:id', P.ROLES_MANAGE],
    ['DELETE /admin/roles/:id', P.ROLES_MANAGE],
    ['GET /admin/audit-logs', P.AUDIT_VIEW],
    ['GET /admin/pop-ups', P.CONTENT_MANAGE],
    ['POST /admin/pop-ups', P.CONTENT_MANAGE],
    ['PUT /admin/pop-ups/:id', P.CONTENT_MANAGE],
    ['PATCH /admin/pop-ups/:id/enabled', P.CONTENT_MANAGE],
    ['DELETE /admin/pop-ups/:id', P.CONTENT_MANAGE],
    ['GET /admin/site-settings/manage', P.SETTINGS_MANAGE],
    ['PUT /admin/site-settings/:key', P.SETTINGS_MANAGE],
    ['DELETE /admin/site-settings/:key', P.SETTINGS_MANAGE],
    ['GET /admin/payment-methods', P.PAYMENT_METHODS_MANAGE],
    ['PATCH /admin/payment-methods/:id', P.PAYMENT_METHODS_MANAGE],
  ])('%s requires %s', (key, perm) => {
    const r = byKey(key);
    expect(r.policy).toBe('permissions');
    expect(r.permissions).toEqual([perm]);
  });

  it.each([
    'GET /admin/view-all-products',
    'POST /admin/add-to-cart',
    'POST /admin/add-to-buy',
    'POST /admin/add-payment',
    'POST /admin/pathao-webhook',
    'GET /admin/get-buying-history-by-token/:token',
    'POST /admin/confirm-return-or-cancellation',
    'POST /admin/send-customize-tee-request',
    'POST /admin/signin',
    'POST /admin/firebase-signin',
    'POST /customer/create',
    'GET /admin/pop-ups/live',
    'GET /admin/view-active-pop-up',
    'GET /admin/site-settings',
    'GET /admin/checkout/payment-methods',
    'GET /admin/checkout/delivery-fees',
    'GET /admin/sitemap/products',
  ])('storefront / guest route %s stays public', (key) => {
    expect(byKey(key).policy).toBe('public');
  });
});
