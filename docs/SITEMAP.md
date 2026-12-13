# Sitemap

The storefront serves `https://tahamsbd.com/sitemap.xml` (frontend
`pages/sitemap.xml.js`). It lists the public pages search engines should
find:

| Page | Address | Source |
| --- | --- | --- |
| Home | `/` | fixed |
| Menu group | `/categories/<group slug>` | `GET /admin/menu` (hidden groups left out) |
| Series | `/categories/<series slug>` | `GET /admin/menu` (hidden series left out) |
| Product type | `/products/<name>-<id>` | `GET /admin/menu` (disabled types left out) |
| Product | `/products/details/<slug>` | `GET /admin/sitemap/products` |

## `GET /admin/sitemap/products`

Public. Returns `{ "products": ["<slug>", ...] }`: the slugs of products with a
public page, oldest first. A product is listed when it is

- published (`publishable`),
- not combined into another product (`mergedIntoId` is NULL),
- has a slug (`productId`), and
- is listed in at least one product type (the product page is a 404 without one).

One light query, addresses only, because the production server is small
(1 vCPU, 1 GB RAM shared with Postgres and the storefront).

## No `lastmod`

`product.updateAt` changes on every product view (the view counter saves the
row), so it does not say when the page changed. A wrong date is worse than
none, so the sitemap has no `lastmod`.

## Caching

The storefront builds the XML at most once an hour per process and keeps
serving the last good copy if the API fails, so search-engine crawls cost the
backend almost nothing.
