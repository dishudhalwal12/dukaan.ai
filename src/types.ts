import type React from 'react';

export enum Screen {
  DASHBOARD = 'DASHBOARD',
  SALES = 'SALES',
  ORDERS = 'ORDERS',
  INSIGHTS = 'INSIGHTS',
  CATALOG = 'CATALOG',
  SETTINGS = 'SETTINGS',
  ONLINE_STORE = 'ONLINE_STORE', // Kept for potential future use
}

export enum InsightType {
  Suggestion = 'SUGGESTION',
  Forecast = 'FORECAST',
  Alert = 'ALERT',
  Trend = 'TREND',
}

export interface Product {
  id: string;
  name: string;
  price: string;
  stock: number;
  stockUnit: string;
  imageUrl: string;
  /** Cloud `updated_at` when this row came from Supabase; absent for local-only rows. */
  updatedAt?: string;
}

export interface Insight {
  icon: string;
  title: string;
  description: string;
}

// Types for B2C Orders
export interface OrderItem {
  productId: string;
  name:string;
  quantity: number;
  price: string;
}

export enum OrderStatus {
  NEW = 'NEW',
  PREPARING = 'PREPARING',
  READY_FOR_PICKUP = 'READY_FOR_PICKUP',
  COMPLETED = 'COMPLETED',
  REJECTED = 'REJECTED',
  CANCELLED = 'CANCELLED',
}

export interface Customer {
  name: string;
  whatsappNumber: string;
  address: string;
  mapsUrl?: string;
  latitude?: number;
  longitude?: number;
}

export interface Order {
  id: string;
  customer: Customer;
  items: OrderItem[];
  total: number;
  paymentMethod: 'COD' | 'UPI';
  status: OrderStatus;
  timestamp: string; // ISO String
  customerJid?: string;
  /** Owning account (Supabase user id). Absent on ownerless/legacy orders. */
  userId?: string;
  /** The customer account for an order placed through MCP. */
  customerUserId?: string;
  /** Where the order came from. Older rows are WhatsApp orders. */
  channel?: 'whatsapp' | 'mcp' | 'pos';
  /** Cloud `updated_at` when this row came from Supabase; absent for local-only rows. */
  updatedAt?: string;
}

/**
 * A shop's own UPI payment details, shown on the QR for its orders.
 *
 * `upiId` is the shop's UPI handle (e.g. `yourshop@okbank`); a shop that has
 * not set one up has no value here and its orders show no payment QR.
 * `upiPayeeName` is the optional name the customer's payment app displays
 * for that account. Mirrored from the `upi_id` / `upi_payee_name` columns of
 * `business_profiles` — see `saveBusinessProfileToCloud` /
 * `fetchBusinessProfileStateFromCloud` in `src/services/cloudSync.ts`.
 */
export interface ShopUpiDetails {
  upiId?: string | null;
  upiPayeeName?: string | null;
}

export interface UnityDeal {
  id: string;
  productId: string;
  productNameKey: string;
  imageUrl: string;
  wholesalePrice: number;
  retailPrice: number;
  targetQuantity: number;
  currentQuantity: number;
  stockUnit: string;
  participants: number;
  category: string; // e.g., 'Snacks', 'Daily Essentials'
  tag?: string;
  tagColor?: string; // Tailwind CSS classes e.g. 'bg-red-500/20 text-red-300'
}