import { LoginThrottle } from './login-throttle';

describe('LoginThrottle (UNIT – NFR-08)', () => {
  let now = 0;
  const make = () => {
    now = 0;
    return new LoginThrottle(() => now);
  };
  const blocked = (t: LoginThrottle, ip: string, email: string) => {
    try {
      t.start(ip, email);
      return 0;
    } catch (e) {
      return (e as { details: { retryAfterSeconds: number } }).details.retryAfterSeconds;
    }
  };

  it('mỗi IP tối đa 5 lần trong một phút, hết phút thì mở lại', () => {
    const t = make();
    for (let i = 0; i < 5; i += 1) expect(blocked(t, 'ip1', `a${i}@b.co`)).toBe(0);
    now = 20_000;
    expect(blocked(t, 'ip1', 'x@b.co')).toBe(40);
    now = 60_000;
    expect(blocked(t, 'ip1', 'x@b.co')).toBe(0);
  });

  it('dò một tài khoản từ nhiều IP vẫn bị chặn sau 10 lần sai; tài khoản khác không bị ảnh hưởng', () => {
    const t = make();
    for (let i = 0; i < 10; i += 1) expect(blocked(t, `ip${i}`, 'nan-nhan@b.co')).toBe(0);
    expect(blocked(t, 'ip-moi', 'nan-nhan@b.co')).toBe(900);
    expect(blocked(t, 'ip-moi', 'khac@b.co')).toBe(0);
    now = 900_000; // khóa tạm, tự mở sau 15 phút để kẻ xấu không khóa vĩnh viễn được tài khoản người khác
    expect(blocked(t, 'ip-moi', 'nan-nhan@b.co')).toBe(0);
  });

  it('đăng nhập đúng thì xóa số lần sai của tài khoản', () => {
    const t = make();
    for (let i = 0; i < 9; i += 1) t.start(`ip${i}`, 'a@b.co');
    t.succeeded('a@b.co');
    for (let i = 0; i < 10; i += 1) expect(blocked(t, `ip2${i}`, 'a@b.co')).toBe(0);
  });

  it('bộ đếm hết hạn được dọn, không phình bộ nhớ khi bị spam email ngẫu nhiên', () => {
    const t = make();
    for (let i = 0; i < 1000; i += 1) t.start(`ip${i}`, `x${i}@b.co`);
    now = 1_000_000;
    t.start('ip', 'a@b.co');
    expect(t.size).toBe(2);
  });
});
