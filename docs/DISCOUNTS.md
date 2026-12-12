# Discounts (phase 1: product type + product, with dates)

Automatic discounts, set by staff with the `pricing:discount` permission. No
codes: the shopper gets them without doing anything. Coupons (phase 2) and
membership (phase 3) are not built yet.

## The rule

A product can have:

- its **own** discount (product form: percent, optional start, optional end), and
- a **product type** discount for each type it is listed in (Discounts page:
  pick types, percent, optional start/end).

Each is a whole percent 0-100 with an optional window. It is **live** when

```
percent > 0  AND  (no start OR now >= start)  AND  (no end OR now < end)
```

At any moment the shopper gets the **highest live one, never two added
together**. A tie goes to the product's own discount. The code is
`src/Pricing/discounts.ts` (`bestDiscount`); the storefront has an exact copy
in `utils/discounts.js` (frontend). Change both together, then run the
frontend's `npm run check:discount-parity -- --backend <this repo>`, which
compares them on 20,000 random cases.

The price formula itself is unchanged: unit = `ceil(price - discount + vat)`,
line = unit x qty, with the winning percent as the discount.

## Where the data lives

| Column | Meaning |
| --- | --- |
| `product.discountPercentage`, `discountStartsAt`, `discountEndsAt` | the product's own discount |
| `sub_sub_category.discountPercentage`, `discountStartsAt`, `discountEndsAt` | the product type's discount |
| `product.typeDiscounts` (jsonb) | copy of its types' discounts above 0: `[{ typeId, percent, startsAt, endsAt }]` |
| `cart.discountPercent`, `cart.discountSource` | on ordered lines: the discount that won at checkout (`product` / `type`), NULL before this was recorded |

`typeDiscounts` is kept up to date by `refreshProductSummaries` (setting a type
discount, moving a product between types, saving a product). So checkout and
every shop page read the discount from the product row alone, with the same
rule.

All times are stored as `timestamptz`. The admin pages show and enter them in
Bangladesh time and send them with `+06:00`; the API refuses a time without an
offset, with seconds (whole minutes only, so shop pages and checkout switch on
the same minute), an end before the start, or a new end already passed. A date
re-sent unchanged is always accepted, so re-saving a product whose sale ended
works. Setting 0% clears the dates.

## Endpoints

| Method | Path | What |
| --- | --- | --- |
| GET | `/admin/server-time` | public; `{ serverNow }`. Shop pages use it so price switches follow the server's clock, not the shopper's |
| GET | `/admin/discounts/product-types` | types with a discount: percent, window, status, product count |
| GET | `/admin/update-discount/preview` | how many products a type discount would reach (confirm box) |
| PUT | `/admin/update-discount` | `{ categoryIds, discountPercentage, startsAt?, endsAt? }`; 0 removes |
| GET | `/admin/discounts/own` | products in given types that have their own discount (clear tool) |
| POST | `/admin/discounts/own/clear` | clears those products' own discounts |

Setting a type discount no longer writes into each product's own discount (the
old bulk tool did). Products that already have an own discount keep it; the
clear tool removes them when the type discount should apply instead.

## Shop pages and checkout

- Every price is drawn from `bestDiscount` at the server's current minute
  (`Contexts/PriceClock.js`). When a start or end passes, open pages redraw on
  that minute without a reload, including checkout.
- Product and category pages are ISR (60 s). A discount **ending or starting
  on its set time** is exact, because the times are already in the page. A
  discount **set or changed just now** shows on those pages within about a
  minute; cart and checkout read live prices at once.
- Checkout sends the items total the shopper saw (`expectedItemsTotal`). If
  the backend's total differs (a discount started or ended meanwhile), the
  order is refused with 409 "Prices changed while you were checking out ...",
  nothing is saved, and the page reloads the items keeping the form. The field
  is optional, so an older frontend still places orders.

## Deploy

1. Back up the database.
2. Deploy the **backend first**. `synchronize` adds the new columns (all
   nullable or with defaults); nothing is converted and no price changes:
   existing own discounts stay as they are, open-ended.
3. Deploy the frontend right after (until then admins see the old discount
   page, which still works).

## Tests

- `npm test` (unit, includes `src/Pricing/discounts.spec.ts`)
- `npm run test:discount` (e2e on `<DB_NAME>_discount_e2e`): windows, highest
  wins, checkout 409 guard, clear tool, permissions.
- frontend `npm run check:discount-parity -- --backend <this repo>`: the shop's
  copy of the rule matches this one.
