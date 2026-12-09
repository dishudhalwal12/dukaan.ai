
import Papa from 'papaparse';
import { Order, OrderItem, OrderStatus } from '../types.ts';
import { ruleBasedWhatsAppParser } from '../utils/parsers.ts';
import {
  importOrderTotal,
  makeImportOrderId,
  normalizeImportItems,
  normalizeImportOrderId,
  parseImportDate,
  parseImportPrice,
  validateAiNormalizedOrders,
} from '../utils/importOrders.ts';
import { callOpenRouter } from '../utils/openrouterClient.ts';
import { sanitizeCsvField } from '../utils/sanitize.ts';
import { normalizeQuantity } from '../utils/stock.ts';

// Helper to convert an uploaded File to base64
// This is required for inlineData parameter in @google/genai API
const fileToBase64 = (file: File): Promise<string> => {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.readAsDataURL(file);
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        // Extracts the base64 part after the comma 'data:image/jpeg;base64,...'
        resolve(reader.result.split(',')[1]);
      } else {
        reject(new Error('Failed to read file as base64'));
      }
    };
    reader.onerror = error => reject(error);
  });
};

// Shared helper to build order from items. Quantities go through
// normalizeQuantity (a "-5" line counts as 1, never a negative), the id is
// collision-resistant unless the source sheet supplied one, and a preserved
// CSV date wins over "now" (photo/paste imports pass neither and keep now).
const createOrderFromItems = (
  items: OrderItem[],
  options: { orderId?: string; timestamp?: string | null } = {},
): Order => {
  const safeItems = normalizeImportItems(Array.isArray(items) ? items : []);
  return {
    id: options.orderId?.trim() ? options.orderId.trim() : makeImportOrderId(),
    customer: {
        name: "Walk-in Customer",
        // No fabricated walk-in number: '' hides the WhatsApp chat action.
        whatsappNumber: '',
        address: "Local Store",
    },
    items: safeItems,
    total: importOrderTotal(safeItems),
    paymentMethod: 'COD',
    status: OrderStatus.COMPLETED,
    timestamp: parseImportDate(options.timestamp) ?? new Date().toISOString(),
  };
};

const callGeminiWithTimeout = async (prompt: string, timeoutMs: number = 15000): Promise<OrderItem[]> => {
  const systemInstruction = `You are a data extraction assistant. Extract shopping receipt items from the provided text.
Return ONLY a valid JSON array of objects. No markdown. Each object must have "name" (string), "quantity" (number), and "price" (string).`;

  const response = await callOpenRouter({
    contents: prompt,
    config: { systemInstruction, responseMimeType: 'application/json' },
    timeoutMs,
  });
  const text = response.text.trim();
  
  const parsed = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new Error('Not an array');

  return parsed.map((item: any) => ({
    productId: `ai-id-${Math.random().toString(36).substr(2, 9)}`,
    name: item.name || 'Unknown Item',
    // A model (or a CSV cell) can answer "-5"; `Number(x) || 1` let it through
    // because a negative number is truthy.
    quantity: normalizeQuantity(item.quantity),
    price: String(item.price || '0'),
  }));
};

const callGeminiVisionWithTimeout = async (file: File, timeoutMs: number = 20000): Promise<OrderItem[]> => {
    const base64Data = await fileToBase64(file);
    const mimeType = file.type || "image/jpeg";

    const systemInstruction = `You are a data extraction assistant processing shopping receipts.
Extract all the purchased items found in this image.
Return ONLY a valid JSON array of objects. Do not include markdown or \`\`\`json wrappers.
Each object in the array must have ONLY these three keys:
"name" (string name of product), "quantity" (numeric quantity), and "price" (string price).`;

    const response = await callOpenRouter({
      contents: [
        {
          inlineData: {
            data: base64Data,
            mimeType,
          },
        },
        'Extract structured JSON items from this receipt.',
      ],
      config: { systemInstruction, responseMimeType: 'application/json' },
      timeoutMs,
    });
    const text = response.text.trim();
    
    // Parse the JSON strictly
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) throw new Error('Vision returned invalid JSON format');
  
    return parsed.map((item: any) => ({
      productId: `ai-vis-id-${Math.random().toString(36).substr(2, 9)}`,
      name: String(item.name || 'Unknown Item').substring(0, 30),
      quantity: normalizeQuantity(item.quantity),
      price: String(item.price || '0').replace(/[^0-9.]/g, ''),
    })).filter((item: any) => Number(item.price) > 0);
};

export const processPhotoBill = async (file: File): Promise<Order[]> => {
  try {
    const parsedItems = await callGeminiVisionWithTimeout(file);
    
    if (parsedItems.length > 0) {
        return [createOrderFromItems(parsedItems)];
    }
    
    throw new Error('No items identified in the receipt.');
  } catch (error) {
    console.error('Error processing photo bill with Vision:', error);
    throw error;
  }
};

export const processWhatsAppMessage = async (text: string): Promise<Order[]> => {
  try {
    if (!text || text.trim().length === 0) return [];

    const structuredOrders = ruleBasedWhatsAppParser(text);
    if (structuredOrders && structuredOrders.length > 0) {
      return structuredOrders;
    }

    const parsedItems = await callGeminiWithTimeout(`Extract items from this whatsapp message:\n${text}`, 3000);
    if (parsedItems.length > 0) {
      return [createOrderFromItems(parsedItems)];
    }

    return structuredOrders || [];
  } catch (error) {
    console.error('Error processing WhatsApp message:', error);
    // Silent fallback to rule-based if threw error
    return ruleBasedWhatsAppParser(text) || [];
  }
};

export const processCsvFile = async (file: File): Promise<Order[]> => {
  return new Promise((resolve, reject) => {
    Papa.parse(file, {
      header: true,
      skipEmptyLines: true,
      complete: async (results) => {
        // Group rows by the sheet's order id when it has one. The grouping
        // key is internal only: rows without an id become distinct
        // single-item orders with fresh collision-resistant ids (never a
        // per-file generated-1..N sequence that collides on re-import).
        const orderGroups: {
          [groupKey: string]: { items: OrderItem[]; orderId?: string; timestamp?: string };
        } = {};
        let generatedOrderCount = 0;

        results.data.forEach((row: any) => {
            const safeRow = row && typeof row === 'object' ? row : {};
            // Flexible key matching for robust CSV extraction
            const getVal = (keys: string[]) => {
                const foundKey = Object.keys(safeRow).find(k => keys.includes(k.toLowerCase().trim().replace(/_/g, ' ')));
                return foundKey ? safeRow[foundKey] : undefined;
            };

            const name = sanitizeCsvField(getVal(['product', 'name', 'item', 'product name']) || 'Uploaded Item');
            const quantity = normalizeQuantity(getVal(['quantity', 'qty']) || 1);

            const price = String(parseImportPrice(getVal(['price', 'unit price', 'amount', 'rate']) || '0'));

            const orderIdRaw = getVal(['order id', 'orderid', 'id']);
            const groupKey = orderIdRaw ? `raw:${String(orderIdRaw).trim()}` : `generated-${++generatedOrderCount}`;

            // Preserve the sheet's date column when present (day-first
            // dates parsed Indian-style); absent/unusable keeps "now".
            const dateRaw = getVal([
              'date', 'day', 'time', 'datetime', 'date time', 'order date', 'created at', 'timestamp',
            ]);
            const parsedDate = dateRaw !== undefined ? parseImportDate(dateRaw) : null;

            if (!orderGroups[groupKey]) {
                orderGroups[groupKey] = {
                  items: [],
                  orderId: orderIdRaw ? normalizeImportOrderId(orderIdRaw) : undefined,
                  timestamp: parsedDate ?? undefined,
                };
            }
            if (!orderGroups[groupKey].timestamp && parsedDate) {
                orderGroups[groupKey].timestamp = parsedDate;
            }

            orderGroups[groupKey].items.push({
                productId: `csv-raw-${Math.random().toString(36).substr(2, 9)}`,
                name,
                quantity,
                price,
            });
        });

        const distinctOrders = Object.values(orderGroups).map(group =>
          createOrderFromItems(group.items, { orderId: group.orderId, timestamp: group.timestamp }),
        );

        if (distinctOrders.length === 0) {
            resolve([]);
            return;
        }

        // Optional Normalization step via Gemini Text API
        try {
            const rawJsonString = JSON.stringify(distinctOrders);
            const systemInstruction = `You are a data normalization assistant processing CSV orders.
Normalize this raw JSON array of orders. Fix typos in product names and ensure standard numeric pricing formats.
Return EXACTLY a JSON array of order objects. 
Each order object MUST have "id", "customer" (object), "items" (array), "total" (number), "paymentMethod" (string), "status" (string), "timestamp" (string).
Each item within "items" MUST have "productId", "name" (string), "quantity" (number), "price" (string). Ensure order IDs and structures are perfectly preserved.`;

            const response = await callOpenRouter({
              contents: `Normalize these orders: ${rawJsonString}`,
              config: { systemInstruction, responseMimeType: 'application/json' },
              timeoutMs: 15000,
            });
            const text = response.text.trim();
            const normalizedOrders = JSON.parse(text);

            // Validate-or-drop: the model's output must keep every parsed
            // id exactly once, keep each order's item count, and recompute
            // to the parsed total (quantities via normalizeQuantity).
            // Anything else — including a missing/non-string id, which used
            // to throw on `.replace` — falls back to the parsed originals
            // below instead of discarding the import.
            const verifiedOrders = validateAiNormalizedOrders(distinctOrders, normalizedOrders);
            if (verifiedOrders) {
                 resolve(verifiedOrders);
                 return;
            }
            console.warn('CSV AI normalization did not validate against the parsed orders; keeping the parsed originals.');
        } catch (geminiError) {
             console.warn("CSV Normalization via OpenRouter failed/timed out, falling back to raw PapaParse parsed grouped orders", geminiError);
        }

        // Fallback: Use Raw PapaParse output
        resolve(distinctOrders);
      },
      error: (error: any) => {
        console.error('PapaParse error:', error);
        reject(error);
      }
    });
  });
};
