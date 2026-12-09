# Site menu (groups, series, categories, labels)

The storefront menu used to be worked out in the frontend's code: gender
series went under "Men" / "Lumina by Tahams", kids and toddler series under
"Tahams Little Star" with names made up in `storeLabels.js`, the
Elite/Regular switch split a category in two, types with "printed" in the
name were listed last, and "Customize" was left out by name. All of that is
now data that admins manage in the panel. The code holds no menu names.

## The model

```
menu group (optional)   nav_group      Men, Lumina by Tahams, Tahams Little Star
  series                category       Adults, Kids - Boys, Winter 26, Couples
    category            sub-category   Winter, Summer, Others
      label (optional)  nav_label      Elite / Regular, Regular / Printed
        product type    sub-sub-category
```

- **Menu group** (`nav_group`): name, `slug`, `aliases`, `serial`,
  `hideInMenu`. A series has at most one group (`category.navGroupId`,
  SET NULL on delete). A group can't be deleted while it has series.
- **Series** (`category`): new columns `slug` (unique), `aliases`,
  `hideInMenu`, `navGroupId`. `serial` is the series' place in the top row
  when it has no group, or its place inside its group when it has one.
  Groups and series without a group share one top row, ordered by `serial`.
- **Labels** (`nav_label`, per category): name, `sortOrder`, `isDefault`.
  When a category has labels, exactly one is the default (partial unique
  index `UQ_nav_label_default`). A type with no label, or with a label
  from another category, shows under the default. A category with no labels
  is one plain list. A label with no types is not shown. Inside a label,
  types are sorted A–Z. At most 12 labels per category.
- `sub-sub-category.isPremium` and `sub-category.isEnablePremium` are no
  longer read. The columns stay (TypeORM `synchronize` must never drop them).

## Links (slugs)

Every series and group has a `slug`. Its page is `/categories/<slug>`.
Renaming moves the slug to follow the name and keeps the old one in
`aliases` (up to 20), so old links keep working. Slugs are unique across
series **and** groups. When the name is taken, the slug becomes
`<group-slug>-<name>`, else `<name>-2`, `-3`, and so on.

The storefront (`utils/catalog.js` `resolveListing`) resolves a slug in this
order: series slug → group slug → series name (every series with that name)
→ group alias → series alias (every series that has it, so `/toddler` still
lists both toddler series).

"Winter 26" also lists the "winter" categories of the gender series (the
old season rule, kept in `resolveListing`). Remove it once the data is
restructured.

## The start-up migration (runs once, automatically)

`src/Admin/menu/menu-migration.ts`, marker row `menu-v1` in
`nav_menu_migration`. One transaction under an advisory lock. On failure it
logs `Menu migration FAILED`, changes nothing, and the app still starts.

1. Every series gets the slug its page already had (`men-adults`,
   `women-adults`, `winter-26`, ...).
2. Gender series go into the groups **Men** and **Lumina by Tahams** (alias
   `women`). A series for both goes under Men only. A gender series for
   neither is hidden, since it was in no menu before.
3. Kids/toddler series are renamed to their menu names ("Kids - Boys",
   "Kids - Girls", "Toddler - Boys", "Toddler - Girls"). Their old slugs
   (`men-toddler`) and plain names (`toddler`) become aliases. They go into
   **Tahams Little Star** in that order.
4. Top row: the three groups first, then the other series in their old
   order.
5. "Customize" is hidden from the menu.
6. Labels: **Elite / Regular** (Regular the default) where the Elite switch
   was on. **Regular / Printed** (Regular the default) where a type's name
   contains "printed".

Every boot after that, a series without a slug (added by an older copy of
the app) gets one.

The only visible change: the three categories with "Printed" types now show
their other types under a "Regular" heading. Couples' categories are now
listed by id, which was the order of the DB rows before.

## Endpoints (`/api/admin/menu`)

| Method & path | Who | What |
|---|---|---|
| `GET /` | public | the storefront menu, whole: `{entries: [{kind:'group', series:[…]} \| {kind:'series', …}]}` |
| `GET /manage` | catalog:manage | groups, series, categories with labels and type counts (hidden ones too) |
| `POST /groups` `{name}` | catalog:manage | new group, last in the top row |
| `PUT /groups/:id` `{name?, hideInMenu?}` | catalog:manage | rename / hide |
| `DELETE /groups/:id` | catalog:delete | only when empty |
| `PUT /series/:id` `{name?, filename?, navGroupId?, hideInMenu?}` | catalog:manage | a changed group puts the series last in its new place |
| `PUT /order` `{top:[{type,id}], groups:[{id, series:[ids]}]}` | catalog:manage | the whole order. 409 if the page was out of date |
| `POST /categories/:id/labels` `{name}` | catalog:manage | the first label becomes the default |
| `PUT /categories/:id/label-order` `{ids}` | catalog:manage | |
| `PUT /labels/:id` `{name}` | catalog:manage | rename |
| `PUT /labels/:id/default` | catalog:manage | |
| `DELETE /labels/:id` | catalog:delete | its types go to the default. The default can't be deleted while other labels exist |
| `PUT /types/:id/label` `{labelId}` | catalog:manage | `null`: the default. 400 if the label is from another category |
| `PUT /categories/:id/series` `{seriesId}` | catalog:manage | moves a category with its labels and types. 409 if the target has one with that name |
| `PUT /types/:id/category` `{categoryId}` | catalog:manage | moves a type and clears its label. 409 on a name clash |

Bodies accept only the listed fields (any other field returns 400). Every
write runs in a transaction under the advisory lock `nav-menu` and is
audited (`menu.*`).

Changed old endpoints:
- `PUT /admin/updateCategory/:id` only renames and changes the picture.
- `PUT /admin/updateSubCategory/:id` only renames.
- `POST /admin/add-category` (name, picture) makes a series with a slug,
  last in the top row.
- `POST /admin/add-subCategory` takes `categoryId`. Several series can
  share a name (two "Adults").
- The Elite endpoints are gone.

## Deploy

1. **Backend first.** On first boot, look for `Menu moved into data: …` in
   the log (or `Menu migration FAILED`).
2. **Frontend right after.** Until it is deployed, the old frontend still
   builds the menu from names: the renamed kids series ("Kids - Boys") show
   under Men / Lumina, and the old `/categories/men-toddler` style links
   for kids series stop matching. Keep the window short.
3. Check the menu (desktop + mobile drawer), `/categories/men`,
   `/categories/women`, `/categories/toddler`, and an Elite/Regular category.

### Rollback

Redeploy the old backend + frontend. The new columns and tables are ignored
by the old code. `isPremium` / `isEnablePremium` were never changed, so
Elite/Regular works as before. The kids series keep their new names. Rename
them back in the panel ("Tahams Little Star", "Toddler") if the old frontend
stays up for long.

## After deploy: restructure in the panel

The plan is to make "Men" and "Lumina by Tahams" series, with TopWear /
BottomWear categories. Do it with the move tools (Categories page: Series
column; Product types page: Category column). Products, stock and orders
keep pointing at their product type, so a move doesn't touch them. Then
remove the season rule from `resolveListing`.

## Tests

- `src/Admin/menu/menu-rules.spec.ts`: names, slugs, sections, order checks
  (`npm test`).
- `test/menu.e2e-spec.ts` (`npm run test:menu`): the migration on a seeded
  old-style catalogue (runs twice, changes nothing the second time), the
  public menu, permissions (owner / editor / order staff / customer /
  anonymous), groups, series, order, labels, moves, and the old endpoints.
  It uses a throwaway database `<DB_NAME>_menu_e2e`, which is wiped on
  every run.
