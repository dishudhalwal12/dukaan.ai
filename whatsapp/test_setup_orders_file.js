import fs from 'fs';
import os from 'os';
import path from 'path';

// Imported FIRST by any test that must not touch the live environment.
//
// ESM evaluates this module (no deps) before the next import, so everything below
// is in place before dukanBot.js loads whatsapp/.env or any module reads a store.
//
// 1. Both stores are pinned into one throwaway directory. That also makes the
//    suite hermetic: the catalog starts from the defaults instead of whatever the
//    developer's own store/catalog.json happens to contain (which would otherwise
//    change what a search or a price assertion returns).
// 2. The cloud and model credentials are blanked. A developer's .env holds live
//    Supabase and Groq/OpenRouter keys; without this a test run reads the real
//    shop registry (round-1 bug: test_location_memory went red) and can spend real
//    tokens. Precedence does the work: dotenv never overrides a variable that is
//    already set, and these are set first.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dukan-test-store-'));
process.env.DUKAN_ORDERS_FILE = path.join(dir, 'orders.json');
process.env.DUKAN_CATALOG_FILE = path.join(dir, 'catalog.json');
// The other on-disk stores get the same treatment: a test must never read or
// write the developer's real chats/messages or status-bridge dedupe state.
// (store.js and statusBridge.js read these at import, like the two above.)
process.env.DUKAN_CHATS_FILE = path.join(dir, 'chats.json');
process.env.DUKAN_MESSAGES_FILE = path.join(dir, 'messages.json');
process.env.DUKAN_STATUS_BRIDGE_FILE = path.join(dir, 'notified_statuses.json');

// No live registry, no live model — ever, in a test.
process.env.SUPABASE_URL = '';
process.env.SUPABASE_SERVICE_KEY = '';
process.env.GROQ_API_KEY = '';
process.env.OPENROUTER_API_KEY = '';
// OpenCode Go is dukanBot's FIRST provider and the live root .env defines it;
// without this line a suite that reaches the model path spends real tokens
// (Batch 7: trigger_gate Test 34 did exactly that before this blank existed).
process.env.OPENCODE_API_KEY = '';
process.env.LLM_BASE_URL = '';

// The delivery radius is a policy knob a live .env may widen (ours sets 15 km).
// The pipeline tests assert against the 5 km default, so a widened local radius
// flips them red here while CI — a fresh checkout with no .env — stays green.
// Pin the default the tests were written against. (test_shop_matching saves and
// restores this value around its own override, so pinning is safe.)
process.env.DUKAN_MAX_DELIVERY_KM = '5';
