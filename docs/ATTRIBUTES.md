# Colours, sizes and fabrics ("Manage attributes")

Admin page: `/admin/attributes` (tabs: Colours, Sizes, Fabrics). Code:
`src/Admin/attributes/` (rules in `attribute-rules.ts`, unit tests next to
it; end-to-end tests in `test/attributes.e2e-spec.ts`, `npm run test:attributes`).

## Endpoints

| Method | Path | Permission |
| --- | --- | --- |
| GET | `/admin/attributes/:kind` | `catalog:manage` |
| POST | `/admin/attributes/:kind` `{ name, colorCode? }` | `catalog:manage` |
| PUT | `/admin/attributes/:kind/:id` `{ name?, colorCode? }` | `catalog:manage` |
| DELETE | `/admin/attributes/:kind/:id` | `catalog:delete` |

`kind` is `colors`, `sizes` or `fabrics`. The list returns
`{ id, name, colorCode?, productCount }`. Audit actions:
`catalog.attribute_create`, `catalog.attribute_update`,
`catalog.attribute_delete`.

The old `POST /admin/add-color`, `/admin/add-size`, `/admin/add-fabric` and
`DELETE /admin/deleteSize/:id` go through the same service, so they follow
the same rules. (Before this, `deleteSize` deleted a size even while products
used it, taking its variants' stock with it, and the add endpoints saved the
raw request body.)

## Rules

- **Names** are trimmed, runs of spaces become one, at most 50 characters.
- **No duplicates, whatever the capitals**, within one kind: "Navy Blue",
  "navy blue" and "NAVY  BLUE" are the same name. The same name in two kinds
  (a size and a fabric) is fine.
- **Colour codes** are `#RGB` or `#RRGGBB`, saved as `#RRGGBB` in capitals.
  Two colours may not share a code (the old product edit form finds the
  colour by its code).
- Rows saved before these rules may already clash. An edit that keeps the
  name (and code) unchanged is accepted; the admin page marks rows that share
  a name so one can be renamed.
- Every write takes a per-kind Postgres advisory lock, so two admins saving
  the same name at the same moment can't both get in. There is no unique
  index: production may hold old duplicates, and an index would stop the app
  from starting.

## What counts as "in use" (blocks delete)

Any product, including hidden and combined ones:

- **Colour**: `product.colorId`, or any `product_color` row, **including a
  retired one** (a colour removed from a product). Retired colours' variants
  are on old order lines, and the database refuses (`RESTRICT`) to delete a
  colour they point at.
- **Size**: a listing (`product_size_category.sizeId`) or a **live**
  variant (`product_variant.sizeId`, not retired). A size only retired
  variants had may be deleted; those variants go with it (`CASCADE`), and
  their old order lines keep the size name (docs/PRODUCT_VARIANTS.md).
- **Fabric**: `product.fabricId`.

A refused delete is a 409 that names up to three of the products.

## Renaming

Products point at an attribute by id, so a rename shows everywhere at once.
One exception: old cart and order lines without a variant (from before
variants) find their size by **name**. Renaming a size also renames those
lines (`cart.size` where `variantId IS NULL` and the name matches), so stock
lookups and returns keep working. Lines that have a variant keep the size
name they were sold with. Colour names on cart lines are labels only and are
left as they were.
