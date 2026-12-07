# Product variants

A product can come in several colours (each with its own photos and its own
stock per size), and each size can have its own price. The admin enters all
colours and sizes in one product form.

Phase 1 (already live) only mirrored the old stock into shadow tables. This
release (phases 2 to 4) makes the variants the real stock and adds the new
admin form and storefront. Phase 5, removing the old tables, comes later.

## The model

| Table | One row per | Holds |
|---|---|---|
| `product_color` | product x colour | colour, order (`sortOrder`), `retired` |
| `product_variant` | product colour x size | **stock**, `priceOverride` (own price, NULL = `product.sellingPrice`), `retired` |
| `product_size_category` (old) | product x product type x size | only *lists* the product in a type (Men's Tees, Women's Tees...) |
| `product` | product | as before, plus the card summary `colourCount`, `colourIds`, `priceFrom`, `priceTo` |
| `cart` | order/cart line | plus `variantId` and `colorName` |

Rules:

- **Stock is shared across product types.** Men's S and Women's S of one
  colour are the same garment and the same stock. The product type is only a
  browsing label.
- `product_size_category.quantity` is still written: it is the size's total
  over all colours, so old screens and old cached pages show the right number.
- **Price:** `priceOverride ?? sellingPrice`. Discount and VAT stay on the
  product. The line total is `ceil((price - discount + vat) x qty)`, unchanged
  (`src/Variants/variant-stock.plan.ts` `basePriceOf`, frontend
  `utils/pricing.js`).
- **Removed sizes and colours are retired, not deleted**, so old order lines
  keep their colour and size, and the same row comes back if the size or colour
  is added again.
- **Card summary:** `refreshProductSummaries` (`src/Variants/product-summary.ts`)
  runs wherever colours or prices change, and at start-up. `colourIds` feeds the
  shop's colour filter (any colour matches). `priceFrom`/`priceTo` give
  "from ৳X" and the price filter.
- **Add to cart:** a product with several colours needs a `variantId`,
  otherwise "Please choose a colour." A sold-out variant returns 409 "Sorry,
  this size is sold out in that colour." A one-colour product still accepts the
  old payload (size + category), which old ISR-cached pages still send.
- **Locks**, everywhere: variants, then `product_size_category`, then `product`.
  Use `updateReturning` (`src/Variants/sql.ts`) for UPDATE/DELETE ... RETURNING,
  because TypeORM's `manager.query` returns `[rows, count]` for those.

## The start-up migration (runs once, automatically)

`VariantStockService.onModuleInit` runs `migrate()` in one transaction, under
an advisory lock. It is idempotent: the next boot logs
`Variant stock: data already in the phase-2 shape.`

1. Each product's stock moves from per-type rows to one number per colour x
   size. **When the copies in different types differ, the LOWEST wins** (the
   user's rule, 2026-12-07). Production copies stock into each type
   (5/5, 4/4...) rather than splitting it, so summing would double it.
2. Open cart lines and order lines are linked to their variant.
3. The old rows are set to the shared number.
4. Every product's card summary is filled in (this also backfills `colourIds`
   on later deploys).

If it fails, **nothing is changed**, the error is logged as `VariantStock`,
and orders and stock changes answer 503 ("Ordering is paused...") until a
restart succeeds. Browsing keeps working.

## Deploy runbook

Backend first, then frontend. The new backend still accepts everything the
old frontend sends.

1. **Before restarting anything**, pull the new code on the production server
   (the running backend keeps running the old build) and run the read-only
   check from it. Only the new script can preview the migration. It is safe:
   READ ONLY transaction, does not boot the app.

   ```
   git pull
   npm run variants:check -- --csv recount.csv
   ```

   (The old script only prints "Variant mirror ... OK" and ignores `--csv`.)

   It prints exactly what the migration will do: products, how many sizes
   differ between types (they take the lowest), products that will become sold
   out, and cart/order lines that cannot be linked. `recount.csv` lists every
   differing size for staff to recount. Read it before going on.

2. **Back up the database.** The stock merge cannot be undone without the
   backup.

3. **Stop the old backend before starting the new one.** The phase-1 code
   mirrors the old rows back into `product_variant` and would delete the
   phase-2 variants if both ran at once.

4. Deploy and start the backend. `synchronize` adds the new columns. The log
   shows one `Variant migration: ...` line with the counts. It should match step 1.

5. Run the check again:

   ```
   npm run variants:check
   ```

   Expect `OK` and exit code 0.

6. Deploy the frontend.

7. Smoke test:
   - a product page with several colours;
   - add a size to the cart and check out (cash on delivery) with a test
     account, then cancel the order and see the stock come back;
   - the admin "Add product" form;
   - the stock modal in All products;
   - the shop's colour and price filters.

8. Give staff `recount.csv`, and correct counts in the stock modal.

### Rollback

Deploying the previous build boots fine and keeps the shared stock numbers
(tested in a deploy rehearsal). But `synchronize: true` makes it **drop
everything it doesn't know**:

- the new columns: per-size prices, `retired`, the card summary,
  `cart.variantId` and `colorName`;
- its phase-1 mirror then rebuilds the variants from the old rows, so extra
  colours added in the new form are lost too.

So roll back only in the first hours, before staff add multi-colour products,
or restore the backup. The stock merge itself (lowest copy) stays either way.
Only the backup from step 2 restores the per-type numbers.

## Admin

- **Add / edit product** (`POST /admin/products`, `PUT /admin/products/:id`):
  - choose sizes and their own prices;
  - tick the product types each size is listed in;
  - add colours, each with stock per size and its own photos.
- Edits send the stock the form showed (`stockBefore`) and apply the
  *difference*, so an order placed while the form was open is not overwritten.
- **Stock modal** (All products): `PUT /admin/update-variant-stock/:id`,
  changes per variant, relative.
- **Photos:** `POST /admin/products/:id/pictures` (with `productColorId`) and
  `DELETE /admin/products/:id/pictures/:pictureId`.
- The old product forms refuse a product with several colours (409), instead
  of flattening it.

## Tests

- `npm test`: the pure rules (`variant-stock.plan.spec.ts`,
  `product-form.spec.ts`).
- `npm run test:variants`: end-to-end on a throwaway database. Covers:
  - the migration and its preview;
  - shared stock, colours, prices and the form;
  - photos, retire and revive, and the card summary;
  - the customer order page showing the colour.
- `test:stock`, `test:totals`, `test:discount`, `test:rbac`, `test:pop-ups`,
  `test:uploads` and `test:nav-groups` must stay green.
