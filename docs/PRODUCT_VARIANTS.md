# Product variants rollout

Goal: a product can be sold in several colours (with their own photos), and
each size can have its own price, without changing anything that works today.

A **variant** = product x colour x category (the gender line the customer
picks, e.g. "T-Shirt, Men") x size. It holds the stock, and optionally a
price that replaces `product.sellingPrice`. Discount and VAT stay on the
product, so the line formula stays `ceil((price - discount + vat) x qty)`.

Every phase can be released on its own, and the site keeps working if we stop
after any of them.

| Phase | What | Visible to customers? |
|---|---|---|
| **1 (this branch)** | Shadow tables `product_color` + `product_variant`, kept equal to `product.color` + `product_size_category` | No |
| 2 | Backend reads/writes variants: cart lines point at a variant, orders snapshot the unit price, colour and size; stock is deducted on the variant | No |
| 3 | Storefront: colour swatches with their own photos, price per size, "from ৳X" on cards | Yes |
| 4 | Admin: colours x sizes grid (stock, price, SKU per cell), photos per colour | Admin only |
| 5 | Remove `product_size_category` and `product.color` (after a backup, as a migration) | No |

## Phase 1: what it does

- Two **new** tables. No existing table gets a column, constraint or index
  (`test/variants.e2e-spec.ts` checks the foreign keys; a deploy simulation
  diffed the full schema before/after).
- `src/Variants/variant-sync.service.ts` copies stock rows into variants:
  - on every app start (in the background, start-up time unchanged);
  - after creating a product, editing a product, adjusting stock on the
    inventory page, and placing an order (after the order commits).
- `product_size_category` stays the source of truth. **Nothing reads the
  variant tables yet.**
- A sync error is logged (`VariantSync`) and swallowed: it can never fail a
  product save, a stock change or an order. The next sync repairs it.
- Variant ids stay stable when a product is edited, even though the product
  edit deletes and re-creates every stock row.
- Kill switch: `VARIANT_SYNC=off` in `.env`, then restart.

Known data quirk, reported but not changed: if a product has two stock rows
for the same category + size, the old code reads one of them arbitrarily;
the variant copies the lowest-id row. `variants:check` lists them.

## Phase 1: deploy runbook

1. **Before deploying**, on the production server (read-only, safe):

   ```
   npm run variants:check
   ```

   It prints the shape of today's stock data. Note any duplicate keys.
   It does not boot the app and opens a READ ONLY transaction.

2. Back up the database.
3. Deploy the backend as usual and restart it. `synchronize` creates the two
   tables; the log shows a line like
   `Variant mirror: 412 products, 412 updated, 0 failed, 0 duplicate size rows`.
4. Run `npm run variants:check` again. Expect `OK` and exit code 0.
5. Use the site normally for a few days (add/edit products, take orders) and
   run the check once more. Still `OK` = ready for phase 2.

**Rollback:** deploy the previous build. The two tables are simply ignored
(drop them later if you like: `DROP TABLE product_variant, product_color;`).
No other data was changed.

## Tests

- `npm test`: planner unit tests (`src/Variants/variant-sync.plan.spec.ts`).
- `npm run test:variants`: end-to-end against a throwaway database
  `<DB_NAME>_variants_e2e`, wiped on every run. Drives the real create / edit /
  stock / order / delete paths, deploying onto existing data, concurrent
  syncs, and a broken variant table.
- `npm run test:rbac` still passes (55/55).
