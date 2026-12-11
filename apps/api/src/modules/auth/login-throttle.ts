import { HttpStatus, Inject, Injectable, Optional } from '@nestjs/common';
import { AppException } from '../../common/app-exception';

export const THROTTLE_CLOCK = Symbol('THROTTLE_CLOCK');

const IP_LIMIT = { max: 5, windowMs: 60_000 }; // NFR-08
const ACCOUNT_LIMIT = { max: 10, windowMs: 15 * 60_000 };

interface Counter {
  count: number;
  resetAt: number;
}

/**
 * Chống dò mật khẩu (NFR-08). Đếm theo IP, và theo tài khoản vì kẻ tấn công có thể đổi IP (OWASP Authentication Cheat Sheet).
 * Khóa tài khoản chỉ tạm thời, để không ai khóa vĩnh viễn được tài khoản của người khác.
 * Email không tồn tại cũng bị đếm như thường nên 429 không tiết lộ email nào có tài khoản.
 * Bộ đếm nằm trong RAM: đủ cho một instance API; chạy nhiều instance thì chuyển sang kho dùng chung.
 */
@Injectable()
export class LoginThrottle {
  private readonly counters = new Map<string, Counter>();

  constructor(@Optional() @Inject(THROTTLE_CLOCK) private readonly now: () => number = () => Date.now()) {}

  get size(): number {
    return this.counters.size;
  }

  /** Gọi trước khi kiểm tra mật khẩu. Đếm ngay từ đầu để nhiều request song song không lách được giới hạn. */
  start(ip: string, email: string): void {
    this.prune();
    this.hit(`ip:${ip}`, IP_LIMIT);
    this.hit(`email:${email}`, ACCOUNT_LIMIT);
  }

  /** Đăng nhập đúng: xóa số lần sai của tài khoản. Bộ đếm IP giữ nguyên. */
  succeeded(email: string): void {
    this.counters.delete(`email:${email}`);
  }

  private hit(key: string, limit: { max: number; windowMs: number }): void {
    const now = this.now();
    const counter = this.counters.get(key) ?? { count: 0, resetAt: now + limit.windowMs };
    if (counter.count >= limit.max) {
      const retryAfterSeconds = Math.ceil((counter.resetAt - now) / 1000);
      throw new AppException(
        'TOO_MANY_ATTEMPTS',
        'Bạn đã thử đăng nhập quá nhiều lần. Vui lòng thử lại sau.',
        HttpStatus.TOO_MANY_REQUESTS,
        { retryAfterSeconds },
      );
    }
    counter.count += 1;
    this.counters.set(key, counter);
  }

  private prune(): void {
    const now = this.now();
    for (const [key, c] of this.counters) if (c.resetAt <= now) this.counters.delete(key);
  }
}
