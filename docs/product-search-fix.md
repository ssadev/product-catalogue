# Product search fix: word-aware matching

Branch: `fix/product-search-word-matching` (from `feat/product-catalogue-poc` at `e75a7fb`).

## 1. Problem Statement

Searching for `men` in the UI returned 13 products, 9 of them unrelated: every women's clothing
item, a women's bracelet, a hard drive and a ring. Customers searching for men's products saw
women's products mixed in.

## 2. Existing Implementation

Search lives in `CatalogService.search()` (`api/src/services/catalogService.ts`). Fake Store has
no search endpoint, so the API filters its cached catalogue. `GET /api/products?q=` validates the
term with zod (trimmed, 1–200 chars) and calls the service; the web app's `SearchPage` renders
whatever the API returns.

Before this fix the service did a case-insensitive **literal substring** match:

```ts
const needle = term.toLowerCase();
return products.filter((p) =>
  [p.title, p.description, categoryName.get(p.category) ?? ''].some((text) =>
    text.toLowerCase().includes(needle),
  ),
);
```

This was a deliberate PoC assumption, recorded in `DECISIONS.md` ("literal substring match") and
in the design spec. The tests covered `jacket`, `jewelery`, regex metacharacters and no-match, but
never a term that occurs inside another word.

## 3. Root Cause Analysis

`String.prototype.includes` has no notion of word boundaries, so `"men"` is found inside other
words. Matches for `q=men` on the live catalogue, by the text that matched:

| id | Product | Matched inside |
|---|---|---|
| 1–4 | Men's clothing | `Mens` (title), `men's clothing` (category) — correct |
| 5 | John Hardy **Women's** bracelet | title `Women's` |
| 7 | White Gold Plated Princess | description `Engagement` |
| 9 | WD 2TB **Elements** drive | title `Elements` |
| 15–20 | All women's clothing | title `Women`, category `women's clothing` |

`men's` was also wrong (11 results), because `"women's"` contains `"men's"`. So the bug is in
the matching rule itself, not in the UI, the route, the adapter or the data.

## 4. Steps Taken to Reproduce the Issue

All against the running Docker Compose stack (`web` on `:8080` proxying `/api` to `api`), before
any code change:

1. API: `curl -G http://localhost:8080/api/products --data-urlencode q=<term>` for each term below.
   `men` → 13 results (ids 1,2,3,4,5,7,9,15–20); `men's` → 11 (ids 1–5, 15–20).
2. Browser (ego-lite): opened `http://localhost:8080/`, typed `men` into the search box, pressed
   Enter. The results page (`/search?q=men`) listed the same 13 products, including all six
   women's clothing items, "WD 2TB Elements…" and "White Gold Plated Princess". Same for `men's`
   (11 products).
3. Unit tests: the new tests in step 9 were written first and run against the old implementation:
   11 failed, for the reasons above.

## 5. Proposed Solution

Make search word-aware instead of substring-based, without changing the API contract, routes,
ports, adapters or web app:

- Split text into words (Unicode-aware) and compare words, not raw strings.
- Prefer **whole-word** matches (allowing plural and possessive forms), so `men` matches `Mens`
  and `men's` but not `women` or `menu`.
- Keep partial-word search (`jewel` → `jewelery`, `jack` → `jacket`) by falling back to
  **word-prefix** matching only when no product in the catalogue contains the term as a whole word.
- Require every term in a multi-word query to match.

Alternatives considered and rejected:

| Option | Why not |
|---|---|
| Whole-word only | Breaks partial searches such as `jewel` and `jack`. |
| Word-prefix only | `men` would still match `menu`, `mentor`, etc. |
| Rank whole-word matches above prefix matches | False positives still appear, just lower down; the bug is that they appear at all. Results are also unranked today. |
| Minimum prefix length | Does not help: `menu` is longer than `men`. |
| Search engine (Meilisearch, Elasticsearch, Postgres full-text search) | The right long-term answer, but a new adapter plus infrastructure; too big for this fix. |

## 6. Search Algorithm — step-by-step explanation

Implemented in `CatalogService.search(term)` with two small module-level helpers.

1. **Tokenize the query.** `tokenize()` lowercases, removes apostrophes (`'`, `‘`, `’`, `ʼ`) so
   possessives collapse (`Men's` → `mens`), then splits on any run of characters that are not
   Unicode letters or digits (`/[^\p{L}\p{N}]+/u`) and drops empty strings.
   `"Slim-Fit T-Shirts"` → `["slim", "fit", "t", "shirts"]`.
2. **No words, no results.** If the query has no tokens (`.*`, `(`, `...`, `-`, blank) return `[]`.
   The route already rejects blank terms with 400; this guards the service on its own.
3. **Tokenize each product** once per request: title + description + category display name.
4. **Collect the catalogue vocabulary:** the set of all product words.
5. **Pick a matcher per query term, using the whole catalogue:**
   - If any catalogue word is the **same word** as the term, the term uses *exact* matching.
     Same word = equal, or one is the other plus `s` or `es` (`men`/`mens`, `jacket`/`jackets`,
     `dress`/`dresses`), in either direction.
   - Otherwise the term uses *prefix* matching: a product word that starts with the term.

   The decision is made once per term across the catalogue, not per product. So for `men`, every
   product is held to whole-word matching; a product mentioning `menu` cannot sneak in through the
   prefix path just because it has no exact `men`.
6. **Filter products:** keep a product when every term's matcher accepts at least one of its words
   (AND across terms). Order is the catalogue order, as before.

## 7. Before vs After Behaviour

Live API through the web proxy (`GET /api/products?q=…`), real Fake Store data. Ids with category.

| Query | Before | After |
|---|---|---|
| `men` | 13: 1–4 men's, 5, 7, 9, 15–20 women's | **4**: 1–4 men's |
| `women` | 7: 5, 15–20 | 7: 5, 15–20 (unchanged) |
| `men's` | 11: 1–4 men's, 5, 15–20 women's | **4**: 1–4 men's |
| `menu` | 0 | 0 |
| `jack` | 4: 3, 15, 16, 17 | 4: 3, 15, 16, 17 (prefix fallback) |
| `jewel` | 4: 5, 6, 7, 8 | 4: 5, 6, 7, 8 (prefix fallback) |
| `slim fit` | 2: 2, 4 | 2: 2, 4 |
| `.*` | 0 | 0 |
| `elements` | 1: 9 | 1: 9 |
| `engagement` | 1: 7 | 1: 7 |
| blank (`q=%20`) | 400 | 400 |

Notes:

- `slim fit` returned `2, 4` before only because the exact phrase appears in those titles. Now it
  means "both words", independent of order and position.
- Product 1 (Fjallraven backpack) matches `men` through its category "men's clothing". That is a
  known Fake Store data quirk, shown as-is (see `DECISIONS.md`, "Source data quality").
- Behaviour that changed beyond the bug: searches for fragments inside a word (`acket`), and
  punctuation-only searches (`(`, `-`, `'`) no longer match anything.

## 8. Code Changes and Files Modified

| File | Change |
|---|---|
| `api/src/services/catalogService.ts` | `search()` rewritten as described; new private helpers `tokenize()` and `isSameWord()`. |
| `api/test/services/catalogService.test.ts` | New search tests on the real fixture, plus an in-memory catalogue containing `menu`, `Union Jack`, `Elements`, `engagement`. |
| `api/test/http/productRoutes.test.ts` | HTTP regression test for `GET /api/products?q=men`. |
| `DECISIONS.md` | "Search scope" row updated to the new semantics. |
| `docs/superpowers/specs/2026-11-24-product-catalogue-design.md` | Search assumption updated, pointing here. |
| `docs/product-search-fix.md` | This document. |

Not changed: routes, request validation, ports, adapters, web app, Docker/infra. The response
shape of `GET /api/products?q=` is unchanged (`Product[]`).

## 9. Test Cases and Results

Written first, run against the old code (11 failed, 28 passed in the two files), then the fix was
implemented.

`CatalogService.search` (fixture = Fake Store snapshot, same 20 products as live):

| Test | Expectation |
|---|---|
| matches title or description, case-insensitively *(existing)* | `jacket`, `JACKET` → 3, 15, 16, 17 |
| matches the category display name *(existing)* | `jewelery` → 5–8 |
| treats regex metacharacters literally *(existing)* | `(` resolves to an array; `.*` → `[]` |
| returns an empty list when nothing matches *(existing)* | `zzzz-no-match` → `[]` |
| does not match a term inside another word | `men` → 1–4 only |
| treats possessive and plural forms the same | `men's`, `MENS` → 1–4; `jackets` → 3, 15, 16, 17 |
| matches women without matching men | `women`, `women's` → 5, 15–20 |
| still finds whole words that contain another search word | `elements` → 9; `engagement` → 7 |
| falls back to word-prefix matching | `jack` → 3, 15, 16, 17; `jewel` → 5–8 |
| requires every term to match | `slim fit` → 2, 4; `slim jacket` → `[]` |
| returns nothing for a term with no words | `''`, `'   '`, `(`, `...`, `'`, `-` → `[]` |

`CatalogService.search with words that share a prefix` (in-memory catalogue:
a "Mens Cotton Jacket", b "Chalkboard Cafe Menu Stand", c "Women's Rain Jacket",
d "Union Jack Cushion" with "Elements … engagement" in its description):

| Test | Expectation |
|---|---|
| men matches neither menu nor women | `men` → a |
| menu does not match men | `menu`, `menus` → b |
| decides exact vs prefix across the whole catalogue, per term | `jack` → d only (exact exists); `jacke` → a, c (prefix); `rain jac` → c (exact + prefix) |

HTTP (`api/test/http/productRoutes.test.ts`):

| Test | Expectation |
|---|---|
| `GET /api/products?q=men` returns only men's products | 200, ids 1–4, every `category === 'mens-clothing'` |

Results after the fix: API `npm test` → **13 files, 87 tests passed**. No existing test was changed
or removed.

## 10. Design Decisions and Trade-offs

- **Exact first, prefix as fallback.** Fixes false positives (`men` ↛ `women`, `menu`) while
  keeping partial-word search (`jewel`, `jack`). Cost: once a term is a whole word somewhere in the
  catalogue, longer words that merely start with it drop out. With the in-memory test catalogue,
  `jack` finds only "Union Jack" and not jackets. That is the intended reading: the customer typed
  a complete word. Partial words still work.
- **Decision per term across the catalogue, not per product.** A per-product rule would let
  `menu` products match `men` (no exact `men` in that product → prefix → match), recreating the bug.
  Per term means `rain jac` can use exact for `rain` and prefix for `jac`.
- **Results can change while typing.** `jacke` (prefix) and `jacket` (exact) can differ in edge
  cases. Search runs on submit only today, so this is acceptable.
- **Singular/plural.** Only regular `s`/`es` endings, in either direction. Irregular plurals
  (`child`/`children`, `man`/`men`) and other inflections (`fitted`, `running`) are not equated.
  No stemming library, to keep the rule predictable and dependency-free.
- **Possessives.** Apostrophes (straight, curly, modifier letter) are removed before splitting, so
  `men's` → `mens`, which the plural rule then equates with `men`. Side effect: contractions merge
  (`don't` → `dont`), consistently on both query and catalogue.
- **Relevance and ranking.** Unchanged: results keep catalogue order, no scoring or field weights.
  With 20 products, ranking would add complexity without visible benefit.
- **Architecture.** The change stays in the service, so it applies to any `ProductCatalog`
  adapter. A future data source with native search would be a port/adapter change, as the spec
  already anticipates.

## 11. Performance Considerations

Every search tokenizes every product (title + description + category) and builds the vocabulary
set: O(total words) per request, plus O(terms × vocabulary) to pick matchers and
O(products × terms × words) to filter. Measured locally with `tsx`, calling the service directly
(no HTTP), average over 1,000 searches:

| Catalogue size | Time per search |
|---|---|
| 20 products (fixture) | ~0.13 ms |
| 1,000 products (fixture × 50) | ~5.8 ms |

Fine for a 20-product PoC. Not suitable as-is for tens of thousands of products. The catalogue
object is cached by `CachedCatalog` (same object for the TTL), so a pre-built index could be
memoised per catalogue object (e.g. a `WeakMap`) when needed. Not done now, to keep the change
small.

## 12. Known Limitations

- No stemming beyond `s`/`es`; no irregular plurals, no synonyms (`mens` ≠ `male`).
- No typo tolerance (`jakcet` finds nothing) and no spelling variants (`jewellery` ≠ `jewelery`;
  `jewel` still finds it via prefix).
- No accent folding (`café` ≠ `cafe`); Unicode letters are kept as-is.
- No relevance ranking or field weighting (a title match counts the same as a description match).
- Searching for a fragment inside a word (`acket`) no longer matches; that was only possible
  with substring matching.
- Category name is matched as text; "men's clothing" therefore matches `men`, including the
  mis-categorised Fjallraven backpack (a source data quirk).

## 13. Future Improvements

1. **Pre-tokenize / cache the index** per cached catalogue object when the catalogue grows.
2. **Rank results** (title > category > description, exact > prefix).
3. **Light stemming or a normaliser library** for irregular plurals and inflections; accent
   folding with `String.prototype.normalize('NFKD')`.
4. **Native search behind a port.** A `ProductSearch` port with adapters for PostgreSQL full-text
   search (`tsvector`, `ts_rank`, `pg_trgm` for typos) once products live in Postgres, or
   Meilisearch/Elasticsearch/OpenSearch for typo tolerance, synonyms, facets and ranking at scale.
   `CatalogService.search` would delegate to it; routes and the web app would not change.
5. **Search-as-you-type** only after ranking exists, since exact/prefix switching can change
   results between keystrokes.

## 14. Verification Performed

All run locally on `fix/product-search-word-matching`:

| Check | Result |
|---|---|
| New tests against old implementation | 11 failed / 28 passed (expected red) |
| `api`: `npm run typecheck` | passed (no errors) |
| `api`: `npm test` | 13 files, 87 tests passed |
| `api`: `npm run build` | passed |
| `web`: `npm run typecheck` | passed |
| `web`: `npm test` | 8 files, 30 tests passed (web code unchanged) |
| `web`: `npm run build` | passed |
| `docker compose up -d --build api` | rebuilt; container healthy |
| Live API through `:8080` | results as in section 7 |
| Browser (ego-lite) on `http://localhost:8080` | typed each of `men`, `women`, `men's`, `menu`, `jack`, `jewel`, `slim fit` into the search box and submitted; results matched section 7 (`menu` shows "No products match "menu"."); `/search?q=men` showed only the four men's clothing products |

## 15. Summary

Search used substring matching, so `men` matched `women`, `Elements` and `Engagement`. It now
compares words: whole-word matches (with plural/possessive forms) are used whenever the catalogue
has them, and word-prefix matching is the fallback, decided per term across the whole catalogue.
Every term must match. The change is confined to `CatalogService.search`, the API contract is
unchanged, and it is covered by 16 new tests, including an HTTP regression test for
`GET /api/products?q=men`.
