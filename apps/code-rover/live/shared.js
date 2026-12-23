// What both kinds of room need: replies, room codes and joining limits.
import { capacity } from './engine.js';

const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const json = (value, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
export const code = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), b => alphabet[b % 32]).join('');

// Cloudflare supplies a single address. Group IPv6 privacy addresses by /64.
export function networkGroup(ip) {
  if (!ip) return 'local';
  if (!ip.includes(':')) return ip;
  const [left, right = ''] = ip.toLowerCase().split('::');
  const head = left ? left.split(':') : [];
  const tail = right ? right.split(':') : [];
  const parts = [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail];
  return parts.slice(0, 4).map(n => parseInt(n, 16).toString(16)).join(':');
}

// Accommodate lecture halls behind a single NAT. Returning seats bypass this.
export function admit(buckets, network, now) {
  const burst = 400;
  const last = buckets.get(network) || { at: now, tokens: burst };
  const tokens = Math.min(burst, last.tokens + (now - last.at) / 50);
  if (tokens < 1) return false;
  if (buckets.size >= capacity && !buckets.has(network)) buckets.delete(buckets.keys().next().value);
  buckets.set(network, { at: now, tokens: tokens - 1 });
  return true;
}
