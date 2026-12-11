import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEnv } from 'node:util';

// Local: đọc apps/api/.env vào process.env của sandbox Jest; CI: DATABASE_URL đã có sẵn.
const envFile = join(__dirname, '..', '.env');
if (!process.env.DATABASE_URL && existsSync(envFile)) {
  Object.assign(process.env, parseEnv(readFileSync(envFile, 'utf8')));
}

// Integration test ghi và sửa tồn kho thẳng vào DB: chỉ cho chạy với DB trên máy, không bao giờ với Supabase/production.
const { hostname } = new URL(process.env.DATABASE_URL ?? 'postgresql://localhost');
if (!['localhost', '127.0.0.1', '[::1]'].includes(hostname)) {
  throw new Error(`Từ chối chạy integration test trên DB "${hostname}". Hãy đặt DATABASE_URL trỏ về localhost.`);
}
