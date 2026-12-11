const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Reads ?search=&page=&limit= and returns a Mongo filter plus paging values. */
export function parseListQuery(query, searchFields) {
  const page = Math.max(parseInt(query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || 15, 1), 100);
  const search = String(query.search || '').trim();

  const filter = search
    ? { $or: searchFields.map((f) => ({ [f]: { $regex: escapeRegex(search), $options: 'i' } })) }
    : {};

  return { filter, page, limit, skip: (page - 1) * limit };
}

export async function paginate(Model, { filter, page, limit, skip }, sort) {
  const [data, total] = await Promise.all([
    Model.find(filter).sort(sort).collation({ locale: 'en', numericOrdering: true }).skip(skip).limit(limit),
    Model.countDocuments(filter),
  ]);
  return { data, total, page, limit, pages: Math.max(Math.ceil(total / limit), 1) };
}

export const pick = (obj, keys) =>
  keys.reduce((acc, k) => {
    if (obj[k] !== undefined) acc[k] = obj[k];
    return acc;
  }, {});
