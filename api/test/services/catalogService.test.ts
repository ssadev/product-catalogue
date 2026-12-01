import { describe, expect, it, vi } from 'vitest';
import type { Product } from '../../src/domain/product.js';
import { NotFoundError } from '../../src/errors.js';
import type { FeaturedConfig } from '../../src/ports.js';
import { CatalogService } from '../../src/services/catalogService.js';
import { defaultFeatured, fixtureCatalog, staticFeatured } from '../helpers.js';

const service = (featured: FeaturedConfig = defaultFeatured) =>
  new CatalogService(fixtureCatalog(), staticFeatured(featured));
const ids = (products: { id: string }[]) => products.map((p) => p.id);

describe('CatalogService.getFeatured', () => {
  it('returns the curated home products in configured order', async () => {
    expect(ids(await service().getFeatured())).toEqual(['3', '5', '12', '18', '11']);
  });

  it('skips curated ids that no longer exist, with a warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await service({ home: ['3', '999', '5'], categories: {} }).getFeatured();
    expect(ids(result)).toEqual(['3', '5']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('999'));
  });

  it('caps the home page at 5 products', async () => {
    const result = await service({ home: ['1', '2', '3', '4', '5', '6', '7'], categories: {} }).getFeatured();
    expect(ids(result)).toEqual(['1', '2', '3', '4', '5']);
  });
});

describe('CatalogService.getCategoryProducts', () => {
  it('uses curated top rated ids for the category, the rest go to others', async () => {
    const result = await service().getCategoryProducts('electronics');
    expect(result.category).toEqual({ slug: 'electronics', name: 'electronics' });
    expect(ids(result.topRated)).toEqual(['12', '9']);
    expect(ids(result.others)).toEqual(['10', '11', '13', '14']);
  });

  it('falls back to the top 3 by rating when the category is not curated', async () => {
    const result = await service().getCategoryProducts('mens-clothing');
    expect(ids(result.topRated)).toEqual(['3', '2', '1']);
    expect(ids(result.others)).toEqual(['4']);
  });

  it('ignores curated ids from another category and breaks rating ties by review count', async () => {
    const result = await service({ home: [], categories: { electronics: ['3'] } }).getCategoryProducts('electronics');
    expect(ids(result.topRated)).toEqual(['12', '11', '9']);
    expect(ids(result.others)).toEqual(['10', '13', '14']);
  });

  it('throws NotFoundError for an unknown category', async () => {
    await expect(service().getCategoryProducts('nope')).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('CatalogService.search', () => {
  it('matches title or description, case-insensitively', async () => {
    expect(ids(await service().search('jacket'))).toEqual(['3', '15', '16', '17']);
    expect(ids(await service().search('JACKET'))).toEqual(['3', '15', '16', '17']);
  });

  it('matches the category display name', async () => {
    expect(ids(await service().search('jewelery'))).toEqual(['5', '6', '7', '8']);
  });

  it('treats regex metacharacters literally', async () => {
    await expect(service().search('(')).resolves.toBeInstanceOf(Array);
    expect(await service().search('.*')).toEqual([]);
  });

  it('returns an empty list when nothing matches', async () => {
    expect(await service().search('zzzz-no-match')).toEqual([]);
  });

  it('does not match a term inside another word (women, elements, engagement)', async () => {
    expect(ids(await service().search('men'))).toEqual(['1', '2', '3', '4']);
  });

  it('treats possessive and plural forms of a word the same', async () => {
    expect(ids(await service().search("men's"))).toEqual(['1', '2', '3', '4']);
    expect(ids(await service().search('MENS'))).toEqual(['1', '2', '3', '4']);
    expect(ids(await service().search('jackets'))).toEqual(['3', '15', '16', '17']);
  });

  it('matches women without matching men', async () => {
    const womens = ['5', '15', '16', '17', '18', '19', '20'];
    expect(ids(await service().search('women'))).toEqual(womens);
    expect(ids(await service().search("women's"))).toEqual(womens);
  });

  it('still finds whole words that contain another search word', async () => {
    expect(ids(await service().search('elements'))).toEqual(['9']);
    expect(ids(await service().search('engagement'))).toEqual(['7']);
  });

  it('falls back to word-prefix matching when no whole word matches', async () => {
    expect(ids(await service().search('jack'))).toEqual(['3', '15', '16', '17']);
    expect(ids(await service().search('jewel'))).toEqual(['5', '6', '7', '8']);
  });

  it('requires every term to match', async () => {
    expect(ids(await service().search('slim fit'))).toEqual(['2', '4']);
    expect(ids(await service().search('slim jacket'))).toEqual([]);
  });

  it.each(['', '   ', '(', '...', "'", '-'])('returns nothing for a term with no words: %j', async (term) => {
    expect(await service().search(term)).toEqual([]);
  });
});

describe('CatalogService.search with words that share a prefix', () => {
  const categories = [
    { slug: 'mens-clothing', name: "men's clothing" },
    { slug: 'womens-clothing', name: "women's clothing" },
    { slug: 'homewares', name: 'homewares' },
  ];
  const product = (id: string, title: string, category: string, description = ''): Product => ({
    id,
    title,
    description,
    category,
    price: 10,
    imageUrl: 'https://example.com/p.png',
    rating: { average: 4, count: 10 },
  });
  const products = [
    product('a', 'Mens Cotton Jacket', 'mens-clothing'),
    product('b', 'Chalkboard Cafe Menu Stand', 'homewares', 'Write your daily menu.'),
    product('c', "Women's Rain Jacket", 'womens-clothing'),
    product('d', 'Union Jack Cushion', 'homewares', 'Elements of British design, an engagement gift.'),
  ];
  const search = (term: string) =>
    new CatalogService({ getCatalogue: async () => ({ products, categories }) }, staticFeatured(defaultFeatured))
      .search(term)
      .then(ids);

  it('men matches neither menu nor women', async () => {
    expect(await search('men')).toEqual(['a']);
  });

  it('menu does not match men', async () => {
    expect(await search('menu')).toEqual(['b']);
    expect(await search('menus')).toEqual(['b']);
  });

  it('decides exact vs prefix across the whole catalogue, per term', async () => {
    // "jack" is a whole word in d, so the jackets (a, c) are not prefix matches
    expect(await search('jack')).toEqual(['d']);
    // "jacke" is nobody's whole word, so every word starting with it matches
    expect(await search('jacke')).toEqual(['a', 'c']);
    // each term decides independently: "rain" exact, "jac" prefix
    expect(await search('rain jac')).toEqual(['c']);
  });
});

describe('CatalogService.getProduct', () => {
  it('returns the product by id', async () => {
    expect((await service().getProduct('1')).title).toMatch(/^Fjallraven/);
  });

  it('throws NotFoundError for an unknown id', async () => {
    await expect(service().getProduct('999')).rejects.toBeInstanceOf(NotFoundError);
  });
});
