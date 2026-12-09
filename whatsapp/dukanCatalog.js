import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { fileURLToPath } from 'url';
import { atomicWriteJson, readJsonWithBackup } from './atomicJson.js';

/**
 * Collision-proof catalog id. The old `'p' + Date.now()` minted the SAME id for
 * every product created inside one millisecond (a bulk sync), so rows overwrote
 * each other's identity. A random UUID cannot collide that way.
 */
function newCatalogId() {
  return `p${randomUUID()}`;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(__dirname, 'store');
// Overridable so tests are hermetic: they point this at a throwaway file and get
// the default catalog, instead of depending on whatever the developer's
// store/catalog.json happens to contain.
const CATALOG_FILE = process.env.DUKAN_CATALOG_FILE || path.join(DATA_DIR, 'catalog.json');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const DEFAULT_PRODUCTS = [
  { id: 'p1', name: 'Maggi 2-Minute Noodles', category: 'Snacks', price: 15, unit: 'packet (70g)', inStock: true, keywords: ['maggi', 'maggie', 'noodles', '2-minute'] },
  { id: 'p2', name: 'Maggi Special Masala Noodles', category: 'Snacks', price: 20, unit: 'packet (70g)', inStock: true, keywords: ['maggi', 'maggie', 'masala', 'special'] },
  { id: 'p3', name: 'Maggi Atta Noodles', category: 'Snacks', price: 25, unit: 'packet (72.5g)', inStock: true, keywords: ['maggi', 'maggie', 'atta', 'wheat'] },
  { id: 'p4', name: 'Amul Taaza Milk', category: 'Dairy', price: 27, unit: '500ml pouch', inStock: true, keywords: ['milk', 'doodh', 'amul', 'taaza'] },
  { id: 'p5', name: 'Amul Butter', category: 'Dairy', price: 58, unit: '100g pack', inStock: true, keywords: ['butter', 'makhan', 'amul'] },
  { id: 'p6', name: 'Britannia White Bread', category: 'Bakery', price: 35, unit: '400g loaf', inStock: true, keywords: ['bread', 'white bread', 'britannia'] },
  { id: 'p7', name: 'Coca-Cola', category: 'Beverages', price: 45, unit: '750ml bottle', inStock: true, keywords: ['coca cola', 'coke', 'cold drink', 'soda'] },
  { id: 'p8', name: 'Thums Up', category: 'Beverages', price: 45, unit: '750ml bottle', inStock: true, keywords: ['thums up', 'thumbs up', 'coke', 'cold drink'] },
  { id: 'p9', name: 'Kurkure Masala Munch', category: 'Snacks', price: 20, unit: 'packet (85g)', inStock: true, keywords: ['kurkure', 'chips', 'namkeen', 'munch'] },
  { id: 'p10', name: 'Lay\'s Classic Salted', category: 'Snacks', price: 20, unit: 'packet (50g)', inStock: true, keywords: ['lays', 'lay\'s', 'chips', 'salted'] },
  { id: 'p11', name: 'Parle-G Biscuits', category: 'Biscuits', price: 10, unit: 'pack (130g)', inStock: true, keywords: ['parle-g', 'parleg', 'biscuit', 'chai biscuit'] },
  { id: 'p12', name: 'Good Day Butter Cookies', category: 'Biscuits', price: 20, unit: 'pack (100g)', inStock: true, keywords: ['good day', 'goodday', 'cookies', 'biscuit'] },
  { id: 'p13', name: 'Red Label Tea (Chai Patti)', category: 'Groceries', price: 110, unit: '250g pack', inStock: true, keywords: ['tea', 'chai', 'chai patti', 'red label'] },
  { id: 'p14', name: 'Tata Salt', category: 'Groceries', price: 28, unit: '1kg pack', inStock: true, keywords: ['salt', 'namak', 'tata salt'] },
  { id: 'p15', name: 'Aashirvaad Shudh Chakki Atta', category: 'Groceries', price: 245, unit: '5kg bag', inStock: true, keywords: ['atta', 'flour', 'wheat flour', 'aashirvaad'] },
  { id: 'p16', name: 'Farm Fresh Eggs', category: 'Dairy', price: 42, unit: 'pack of 6', inStock: true, keywords: ['egg', 'eggs', 'ande', 'anda'] }
];

let catalog;

// A missing catalog file is a genuinely new install: seed the defaults.
// A corrupt one recovers from the .bak copy — and if that is unusable too,
// readJsonWithBackup throws at import rather than silently serving the
// default catalog over a merchant's real products.
if (!fs.existsSync(CATALOG_FILE)) {
  catalog = DEFAULT_PRODUCTS;
  try {
    atomicWriteJson(CATALOG_FILE, catalog);
  } catch (err) {
    console.error('Failed to save catalog:', err.message);
  }
} else {
  catalog = readJsonWithBackup(CATALOG_FILE, () => DEFAULT_PRODUCTS, (v) => Array.isArray(v));
}

function saveCatalog() {
  try {
    atomicWriteJson(CATALOG_FILE, catalog);
  } catch (err) {
    console.error('Failed to save catalog:', err.message);
  }
}

const KNOWN_NAME_MAP = {
  'product_maggi': 'Maggi 2-Minute Noodles',
  'product_amul_milk': 'Amul Taaza Milk',
  'product_parle_g': 'Parle-G Biscuits',
  'product_tata_salt': 'Tata Salt',
};

export function getAliasesForName(name) {
  const lower = name.toLowerCase();
  const aliases = [lower];
  const clean = lower.replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  aliases.push(clean);
  clean.split(' ').filter(w => w.length > 2).forEach(w => aliases.push(w));

  if (lower.includes('parle')) {
    aliases.push('parle-g', 'parleg', 'parle g', 'biscuit', 'biscuits', 'chai biscuit');
  }
  if (lower.includes('maggi') || lower.includes('maggie')) {
    aliases.push('maggi', 'maggie', 'noodles', '2-minute');
  }
  if (lower.includes('milk') || lower.includes('amul') || lower.includes('doodh')) {
    aliases.push('milk', 'amul', 'doodh', 'taaza');
  }
  if (lower.includes('salt') || lower.includes('namak') || lower.includes('tata')) {
    aliases.push('salt', 'namak', 'tata');
  }
  if (lower.includes('good day') || lower.includes('goodday')) {
    aliases.push('good day', 'goodday', 'biscuit', 'cookies', 'butter cookies');
  }
  return Array.from(new Set(aliases));
}

function collapseRepeats(str) {
  return String(str || '').replace(/(.)\1+/g, '$1');
}

function boundedEditDistance(a, b, maxDist = 2) {
  const al = a.length;
  const bl = b.length;
  if (Math.abs(al - bl) > maxDist) return maxDist + 1;
  if (a === b) return 0;

  let prev = Array.from({ length: bl + 1 }, (_, i) => i);
  for (let i = 1; i <= al; i++) {
    const curr = [i];
    let rowMin = i;
    for (let j = 1; j <= bl; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const val = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
      curr.push(val);
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    prev = curr;
  }
  return prev[bl];
}

function isFuzzyTokenMatch(queryTok, candidateWord) {
  if (!queryTok || !candidateWord || queryTok.length < 4 || candidateWord.length < 3) return false;
  if (queryTok[0] !== candidateWord[0]) return false;
  const maxDist = queryTok.length >= 6 ? 2 : 1;
  if (boundedEditDistance(queryTok, candidateWord, maxDist) <= maxDist) return true;
  const cq = collapseRepeats(queryTok);
  const cc = collapseRepeats(candidateWord);
  if (cq.length >= 3 && (cq === cc || boundedEditDistance(cq, cc, 1) <= 1)) return true;
  return false;
}

/**
 * Searches ONE catalog. Pure: it reads only the array it is given, so the bot
 * can search the matched shop's catalog without touching the global one.
 * Returns the products in best-match order.
 */
export function searchInCatalog(products, query) {
  const list = Array.isArray(products) ? products : [];
  if (!query || list.length === 0) return [];
  const rawQ = query.toLowerCase().trim();
  const cleanQ = rawQ.replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const allTokens = cleanQ.split(' ').filter(w => w.length > 1);

  const STOP_WORDS = new Set([
    'pack', 'packet', 'packets', 'pkt', 'pkts', 'bottle', 'bottles', 'tube', 'tubes',
    'kg', 'gm', 'g', 'l', 'ml', 'litre', 'liter',
    'chahiye', 'bhai', 'bhaiya', 'bhej', 'do', 'hai', 'kya', 'ka', 'ke', 'ki', 'ko', 'me', 'mein',
    'rate', 'bhav', 'price', 'kitne', 'kitna', 'aur', 'and', 'with', 'se', 'ek', 'do', 'teen',
    'char', 'paanch', 'only', 'sirf', 'bas', 'mang', 'rahe', 'ho', 'abhi', 'fir', 'karo', 'kar', 'yahan',
    'pehle', 'batao', 'batana', 'pucha', 'tha', 'wala', 'wali', 'wale', 'milega', 'milegi', 'hain',
    'all', 'long', 'this', 'that', 'those', 'these', 'there', 'where', 'what', 'which', 'how', 'when', 'why', 'who',
    'saves', 'save', 'saved', 'data', 'get', 'got', 'gonna', 'gotta', 'tell', 'answer', 'question',
    'type', 'names', 'name', 'list', 'bro', 'sir', 'first', 'learn', 'history', 'because', 'irritate',
    'some', 'items', 'item', 'need', 'want', 'looking', 'remove', 'stock', 'store'
  ]);

  let searchTokens = allTokens.filter(t => !STOP_WORDS.has(t) && t.length > 2);
  if (searchTokens.length === 0) return [];
  if (allTokens.length >= 3 && searchTokens.length === 1 && searchTokens[0].length <= 4) {
    // Avoid matching a whole conversational sentence on a single short incidental word
    const singleTok = searchTokens[0];
    const hasExactProduct = list.some(p => (Array.isArray(p.keywords) ? p.keywords : []).includes(singleTok) || String(p.name || '').toLowerCase().split(' ').includes(singleTok));
    if (!hasExactProduct) return [];
  }

  const scored = [];

  for (const p of list) {
    if (!p.inStock) continue;
    const pNameLower = String(p.name || '').toLowerCase();
    const pClean = pNameLower.replace(/[^a-z0-9\s]/g, ' ').trim();
    // Defensive: a malformed row (e.g. keywords stored as a string by an old
    // updateProduct) must degrade to "no keywords", never throw and take the
    // whole search down with it.
    const pKeywords = (Array.isArray(p.keywords) ? p.keywords : []).map(k => String(k).toLowerCase());
    let score = 0;

    // Full phrase match
    if (pNameLower.includes(cleanQ) || pKeywords.includes(cleanQ)) {
      score += 100;
    }

    // Check each search token
    let matchedTokenCount = 0;
    const nameWords = pClean.split(' ');
    for (const tok of searchTokens) {
      const inNameWord = nameWords.includes(tok);
      const inKwExact = pKeywords.includes(tok) || pKeywords.some(k => k.split(/[\s-]+/).includes(tok));
      const inNameSub = pClean.includes(tok);
      const inKwSub = pKeywords.some(k => k.includes(tok));

      if (inNameWord || inKwExact) {
        matchedTokenCount++;
        if (inNameWord) score += 60;
        if (inKwExact) score += 40;
        if (pClean.startsWith(tok)) score += 20;
      } else if (tok.length >= 4 && (inNameSub || inKwSub)) {
        matchedTokenCount++;
        if (inNameSub) score += 10;
        if (inKwSub) score += 10;
      } else if (tok.length >= 4) {
        const kwWords = pKeywords.flatMap((k) => k.split(/[\s-]+/)).filter(Boolean);
        const fuzzyHit =
          nameWords.some((w) => isFuzzyTokenMatch(tok, w)) ||
          kwWords.some((w) => isFuzzyTokenMatch(tok, w));
        if (fuzzyHit) {
          matchedTokenCount++;
          score += 25;
        }
      }
    }

    // Multi-token query bonus: extra weight if ALL search tokens matched
    if (searchTokens.length > 1 && matchedTokenCount === searchTokens.length) {
      score += 50;
    }

    if (score > 0 && matchedTokenCount > 0) {
      scored.push({ product: p, score, matchedTokenCount });
    }
  }

  scored.sort((a, b) => {
    if (b.matchedTokenCount !== a.matchedTokenCount) {
      return b.matchedTokenCount - a.matchedTokenCount;
    }
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    return a.product.price - b.product.price;
  });

  return scored.map(s => s.product);
}

/**
 * Resolves a customer/model item name against ONE catalog.
 *
 * @returns {{status:'ok', product} | {status:'missing'} | {status:'ambiguous', options:product[]}}
 *
 * Never guesses: when several distinct products genuinely match (e.g. "maggi"
 * when the shop stocks three Maggi variants at different prices), the caller must
 * ask which one — ordering the wrong variant is worse than one extra question.
 */
export function resolveCatalogItem(products, rawName) {
  // The exact-name shortcut below used to bypass searchInCatalog's in-stock
  // filter, so a product with stock 0 was still added to the cart. Drop
  // unavailable products before any matching, exact or fuzzy.
  const list = (Array.isArray(products) ? products : []).filter((p) => {
    if (!p) return false;
    if (p.inStock === false) return false;
    if (typeof p.stock === 'number') return p.stock > 0;
    return true;
  });
  const q = String(rawName || '').toLowerCase().trim();
  if (!q || list.length === 0) return { status: 'missing' };

  const exact = list.find((p) => String(p.name || '').toLowerCase() === q);
  if (exact) return { status: 'ok', product: exact };

  const matches = searchInCatalog(list, rawName);
  if (matches.length === 0) return { status: 'missing' };

  const near = matches.slice(0, 3);
  const distinctNames = new Set(near.map((p) => p.name));
  if (distinctNames.size > 1 && near.length > 1 && near[0].price !== near[1].price) {
    return { status: 'ambiguous', options: near };
  }
  return { status: 'ok', product: matches[0] };
}

function canManageCatalogItem(item, { userId = null, isOperator = false } = {}) {
  if (!item) return false;
  if (isOperator) return true;
  if (!userId) return false;
  return Boolean(item.userId) && String(item.userId) === String(userId);
}

export const dukanCatalog = {
  getAll() {
    return catalog;
  },

  getForOwner(userId, { isOperator = false } = {}) {
    if (isOperator) return catalog;
    if (!userId) return [];
    return catalog.filter(p => String(p.userId || '') === String(userId));
  },

  getInStock() {
    return catalog.filter(p => p.inStock);
  },

  getById(id) {
    return catalog.find(p => p.id === id);
  },

  search(query) {
    return searchInCatalog(catalog, query);
  },

  addProduct(item, ownerId = null) {
    const rawName = String(item.name || '').trim();
    const resolvedName = KNOWN_NAME_MAP[rawName] || rawName;
    const newProduct = {
      id: newCatalogId(),
      userId: ownerId || null,
      name: resolvedName,
      category: item.category || 'General',
      price: Number(item.price) || 0,
      unit: item.unit || 'unit',
      inStock: item.inStock !== false,
      keywords: getAliasesForName(resolvedName).concat(
        Array.isArray(item.keywords) ? item.keywords.filter((k) => typeof k === 'string') : []
      )
    };
    catalog.push(newProduct);
    saveCatalog();
    return newProduct;
  },

  updateProduct(id, updates, auth = null) {
    const index = catalog.findIndex(p => p.id === id);
    if (index === -1) return null;
    if (auth && !canManageCatalogItem(catalog[index], auth)) return { forbidden: true };
    if (!updates || typeof updates !== 'object' || Array.isArray(updates)) return null;

    // Allowlist + type checks. The route passes the request body straight
    // through, so anything not listed here (including a forged userId/id) is
    // dropped, and a field with the wrong type rejects the WHOLE update with
    // null — the same "not actionable" return the not-found path already uses,
    // so existing callers (route -> 404) keep working unchanged. Validating
    // before mutating means a bad field can never leave a half-written row
    // behind (the old bug: a string `keywords` was stored verbatim and the
    // next search() threw on `.map`).
    const has = (field) => Object.prototype.hasOwnProperty.call(updates, field);
    const safeUpdates = {};

    if (has('name')) {
      if (typeof updates.name !== 'string' || updates.name.trim().length === 0) return null;
      safeUpdates.name = updates.name.trim();
    }
    if (has('category')) {
      if (typeof updates.category !== 'string') return null;
      safeUpdates.category = updates.category.trim();
    }
    if (has('price')) {
      if (typeof updates.price !== 'number' || !Number.isFinite(updates.price) || updates.price < 0) return null;
      safeUpdates.price = updates.price;
    }
    if (has('stock')) {
      if (typeof updates.stock !== 'number' || !Number.isFinite(updates.stock) || updates.stock < 0) return null;
      safeUpdates.stock = updates.stock;
      // Keep the derived availability flag consistent when the caller only
      // sent a stock count (both fields present: honor them as given).
      if (!has('inStock')) safeUpdates.inStock = updates.stock > 0;
    }
    if (has('inStock')) {
      if (typeof updates.inStock !== 'boolean') return null;
      safeUpdates.inStock = updates.inStock;
    }
    if (has('keywords')) {
      if (!Array.isArray(updates.keywords) || !updates.keywords.every((k) => typeof k === 'string')) return null;
      safeUpdates.keywords = [...updates.keywords];
    }
    // `unit` is the bot catalog's field name; the POS calls it `stockUnit`.
    if (has('unit')) {
      if (typeof updates.unit !== 'string') return null;
      safeUpdates.unit = updates.unit.trim();
    }
    if (has('stockUnit')) {
      if (typeof updates.stockUnit !== 'string') return null;
      if (!has('unit')) safeUpdates.unit = updates.stockUnit.trim();
    }

    catalog[index] = { ...catalog[index], ...safeUpdates };
    saveCatalog();
    return catalog[index];
  },

  deleteProduct(id, auth = null) {
    const index = catalog.findIndex(p => p.id === id);
    if (index === -1) return auth ? { found: false } : false;
    if (auth && !canManageCatalogItem(catalog[index], auth)) return { found: true, forbidden: true };
    catalog.splice(index, 1);
    saveCatalog();
    return auth ? { found: true, deleted: true } : true;
  },

  reload() {
    try {
      // Missing file keeps the current catalog; corrupt files recover from
      // .bak. If both are unusable, keep the last-good in-memory catalog and
      // log loudly — never fall back to serving the defaults over real data.
      // (The initial load above fails closed instead.)
      catalog = readJsonWithBackup(CATALOG_FILE, () => catalog, (v) => Array.isArray(v));
    } catch (err) {
      console.error('[dukanCatalog] reload failed; keeping current catalog:', err.message);
    }
    return catalog;
  },

  // Re-writes the in-memory catalog to disk (see store.flush). Every mutation
  // already saves synchronously; this is the explicit shutdown flush point.
  flush() {
    saveCatalog();
  },

  syncFromStore(products, ownerId = null) {
    // Caller contract (checked, not assumed): the POS auto-syncs its ENTIRE
    // product list on every change (src/contexts/ProductContext.tsx sends the
    // full `products` array whenever it is non-empty, via
    // whatsappService.syncCatalog -> POST /api/dukan/catalog/sync). This is a
    // full snapshot for the owning shop, not a partial patch — so rows absent
    // from the payload are tombstoned (marked out of stock) below, and every
    // field of a present row is upserted.
    if (!Array.isArray(products) || products.length === 0) {
      return ownerId ? catalog.filter(item => String(item.userId || '') === String(ownerId)) : catalog;
    }
    const inScope = (item) => ownerId
      ? String(item.userId || '') === String(ownerId)
      : !item.userId;
    const matchedIdx = new Set();

    for (const p of products) {
      if (!p || typeof p !== 'object') continue;

      // Price: apply only a present AND valid value. Zero is legitimate (a
      // free item) and must overwrite a stale positive price; an invalid one
      // (negative, NaN, unparsable) leaves the stored price untouched instead
      // of zeroing it. The POS sends price as a string ("₹12", "12"), so
      // strings keep the old strip-and-parse treatment.
      let priceNum = null;
      if (p.price !== undefined && p.price !== null && p.price !== '') {
        if (typeof p.price === 'number' && Number.isFinite(p.price) && p.price >= 0) {
          priceNum = p.price;
        } else if (typeof p.price === 'string') {
          const parsed = parseFloat(p.price.replace(/[^\d.]/g, ''));
          if (Number.isFinite(parsed) && parsed >= 0) priceNum = parsed;
        }
      }

      const rawName = String(p.name || '').trim();
      const resolvedName = KNOWN_NAME_MAP[rawName] || rawName;
      const nameValid = resolvedName.length > 0;
      const validKeywords = Array.isArray(p.keywords)
        ? p.keywords.filter((k) => typeof k === 'string')
        : [];
      const unitVal = (typeof p.stockUnit === 'string' && p.stockUnit.trim())
        ? p.stockUnit.trim()
        : (typeof p.unit === 'string' && p.unit.trim() ? p.unit.trim() : null);
      const stockValid = typeof p.stock === 'number' && Number.isFinite(p.stock) && p.stock >= 0;

      const existingIdx = catalog.findIndex(item =>
        inScope(item) &&
        ((p.id != null && String(item.id) === String(p.id)) ||
          (nameValid && String(item.name || '').toLowerCase() === resolvedName.toLowerCase()))
      );
      if (existingIdx !== -1) {
        matchedIdx.add(existingIdx);
        const row = catalog[existingIdx];
        // Full-field upsert: every field the payload actually carries wins.
        if (nameValid) row.name = resolvedName;
        if (typeof p.category === 'string' && p.category.trim()) row.category = p.category.trim();
        if (priceNum !== null) row.price = priceNum;
        if (unitVal) row.unit = unitVal;
        if (stockValid) {
          row.stock = p.stock;
          row.inStock = p.stock > 0;
        } else if (p.inStock !== undefined) {
          row.inStock = Boolean(p.inStock);
        }
        if (nameValid || Array.isArray(p.keywords)) {
          const baseName = nameValid ? resolvedName : (row.name || '');
          row.keywords = Array.from(new Set([...getAliasesForName(baseName), ...validKeywords]));
        }
      } else {
        if (!nameValid) continue; // a nameless row can never be searched or sold
        const aliases = getAliasesForName(resolvedName);
        if (rawName !== resolvedName) aliases.push(rawName.toLowerCase());
        const newRow = {
          id: p.id != null && String(p.id) ? String(p.id) : newCatalogId(),
          userId: ownerId || null,
          name: resolvedName,
          category: (typeof p.category === 'string' && p.category.trim()) ? p.category.trim() : 'General',
          price: priceNum !== null ? priceNum : 0,
          unit: unitVal || 'unit',
          inStock: stockValid ? p.stock > 0 : (p.inStock !== false),
          keywords: Array.from(new Set([...aliases, ...validKeywords]))
        };
        if (stockValid) newRow.stock = p.stock;
        catalog.push(newRow);
        matchedIdx.add(catalog.length - 1);
      }
    }

    // Tombstone-by-absence, scoped to this owner exactly like the match above:
    // a row the full snapshot no longer contains is out of stock (kept in the
    // file so a later re-add revives it with its identity intact), never
    // silently still sellable. Other shops' rows are never touched.
    catalog.forEach((item, idx) => {
      if (inScope(item) && !matchedIdx.has(idx)) {
        item.inStock = false;
        item.stock = 0;
      }
    });

    saveCatalog();
    return ownerId ? catalog.filter(item => String(item.userId || '') === String(ownerId)) : catalog;
  }
};
