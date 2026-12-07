# Combine products

Before variants, one design was entered as several products: one per colour
(`Comet Tee Black`, `Comet Tee White`) and sometimes one per gender. "Combine
products" (admin, Catalog > Combine Products) folds such products into one
product with several colours, so the shop shows one card and one page.

**There is no undo.** Take a fresh database backup before combining many
products. The admin screen asks the admin to confirm that a backup exists.

## What the admin does

1. **Suggestions** tab: products whose names match once colour and gender words
   are removed (`designName` in `src/Variants/combine-plan.ts`) are grouped.
   The admin picks the main product (the one whose page, link and details stay),
   ticks the others, and presses Review. "Not the same design" hides a group for
   good (`product_combine_dismissal`, keyed by its sorted product ids).
2. **Choose by hand**: search any product and build a group.
3. **Review** (`POST /admin/combine-products/preview`) shows what will happen:
   new and shared colours, the stock of every shared colour x size, the sizes
   each product type gains, every photo (`photos`), price changes and what
   moves. Nothing is saved.
4. In the review the admin clicks photos to leave them out (near-duplicate
   uploads). The main product's featured photo (`product.filename` and its
   `isThumbnail` row) is locked: change it in the product form.
5. **Combine** (`POST /admin/combine-products`) needs the preview's
   `fingerprint`, `acceptPriceChanges: true` when a price changes, and
   `dropPhotos`: the files of the photos left out (optional).
6. The result offers a recount list (CSV) of every size that two products both
   held.

Permissions: reading and previewing need `products:edit`; combining needs
`products:edit`, `products:delete` and `inventory:update` together. Every
combine is audited as `products.combine`.

## The rules

All in `planCombine` (`src/Variants/combine-plan.ts`, pure, unit tested).

**Refused** when a product is missing, chosen twice, already combined, a
Couples product, or when products without a colour are mixed with coloured
ones, or sized products with size-less ones.

**Colours**

- A colour the main product does not have moves over whole: its row, its
  variants (stock, own prices), its photos.
- A colour both have is the same garment (men's and women's of one design are
  the same stock). Its sizes are joined, and **the highest stock wins, never the
  sum** (the user's decision, 2026-12-08; it was the lowest before). A size the main
  product had retired comes back with the other product's stock. These sizes
  go on the recount list.
- Order lines of a joined size are repointed to the main product's variant, so
  returns and cancellations restock the right row.
- The combined product keeps one retired colour row so its old order lines
  and the start-up checks stay valid.

**Prices.** Each size gets one price. The main product's price wins; a size
only another product sells takes that product's price. A price equal to the
main product's selling price is stored as no own price. Any change, and any
different discount or VAT, is listed and must be accepted.

**Listings** (product types). Types the main product lacks move over;
duplicates are dropped. Then **every type lists every size**: Adult S-3XL +
Big Boss 4XL-10XL gives both types S-10XL, from the one shared stock. Only
sizes some product listed and that still sell (a live variant) are added;
`verify` refuses a result where a type misses a size.

**Photos.** The other product's photos go to its colour when that colour is new
to the main product; otherwise they become the main product's own photos.
Photo rows that repeat a file the main product already shows are dropped, and
so are the ones the admin left out (`dropPhotos`; the main product's own rows
too). A file that was not offered in the review refuses the combine. The files
themselves are never deleted.

**Everything else moves to the main product:** every order and cart line
(their snapshot of name, colour, size and price stays), wishes, view rows, home
page sections, total views and sales count.

**The combined product** is not deleted: it becomes unpublished and out of
stock, with `mergedIntoId` and `mergedAt` set.

- Its page (`GET /admin/get-product-by-id/:slug`) returns `mergedInto: {id,
  slug, name}` (following chains), and the storefront answers with a permanent
  redirect to the main product, so old links and search results still work.
- Publishing, editing, adding photos or changing its stock answers 409 "This
  product was combined into product #X. Edit that product instead."
- It is hidden from the admin product list, suggestions and search; the
  Combined tab lists it.
- A wish added to it is saved on the main product. A cart add that races with
  a combine lands on the main product, or answers 409 "no longer available,
  refresh".

## Safety

- One combine at a time (advisory lock `74204, 1`).
- Locks in the checkout's order: the other products' cart rows, then
  variants, listings, products. Checkouts running at the same moment wait
  instead of deadlocking.
- Inside the lock the plan is built again. If anything but stock changed since
  the preview (fingerprint), the combine answers 409 and the admin reviews
  again. Stock may change: the result uses the stock at that moment.
- After applying, `verify` checks the result (no leftovers on the combined
  products, no line pointing at another product's variant, no negative stock,
  one price per size, stock rows matching variants). Any failure rolls the
  whole combine back.
- Start-up (`migrate`, `checkVariants`) stays a no-op on combined products.

## Tests

- `npm test -- combine-plan`: the rules (36 tests).
- `npm run test:combine`: end to end on its own database
  `<DB_NAME>_combine_e2e` (33 tests): colours, highest stock, every type lists
  every size (Adult + Big Boss), the photo choice, lines, carts,
  wishes, home rows, cancel after combine, redirect, guards, price consent,
  fingerprint, blockers, rollback, chains, concurrent orders, suggestions.

## Deploy

Backend first. On start `synchronize` adds `product.mergedIntoId`,
`product.mergedAt` and the table `product_combine_dismissal`; nothing else in
the data changes until an admin combines. Then the frontend (admin page and the
redirect).
