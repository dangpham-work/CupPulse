import { compare, getRounds } from 'bcryptjs';
import { AppException } from '../../common/app-exception';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthService, BCRYPT_COST, DUMMY_HASH } from './auth.service';
import { LoginThrottle } from './login-throttle';
import { TokenService } from './token.service';

const tokens = new TokenService({ secret: 'x'.repeat(32), expiresInSeconds: 3600 });

function makeService(user: { create?: jest.Mock; findUnique?: jest.Mock }) {
  const fake = { user: { create: user.create ?? jest.fn(), findUnique: user.findUnique ?? jest.fn() } };
  return new AuthService(fake as unknown as PrismaService, tokens, new LoginThrottle());
}

describe('AuthService (UNIT – FR-09, FR-10)', () => {
  it('register lưu email chữ thường, mật khẩu bcrypt và vai trò CUSTOMER (AC-09.1, AC-09.4)', async () => {
    const create = jest.fn().mockImplementation(({ data }) =>
      Promise.resolve({ id: 'u1', role: 'CUSTOMER', loyaltyPoints: 0, phone: null, ...data }),
    );

    const result = await makeService({ create }).register({
      email: 'Khach@Example.COM',
      password: 'matkhau123',
      fullName: 'Nguyễn Văn A',
    });

    const data = create.mock.calls[0][0].data;
    expect(data.email).toBe('khach@example.com');
    expect(data.passwordHash).not.toContain('matkhau123');
    expect(await compare('matkhau123', data.passwordHash)).toBe(true);
    expect(result).toEqual({
      id: 'u1',
      email: 'khach@example.com',
      fullName: 'Nguyễn Văn A',
      role: 'CUSTOMER',
    });
    expect(JSON.stringify(result)).not.toMatch(/password/i);
  });

  it('register trả 409 EMAIL_TAKEN khi email đã tồn tại (AC-09.3)', async () => {
    const create = jest.fn().mockRejectedValue({ code: 'P2002' });

    await expect(
      makeService({ create }).register({ email: 'a@b.co', password: 'matkhau123', fullName: 'An' }),
    ).rejects.toMatchObject({ code: 'EMAIL_TAKEN', status: 409 });
  });

  it('login đúng thông tin trả accessToken, expiresIn 3600 và user (AC-10.1)', async () => {
    const { hashSync } = await import('bcryptjs');
    const findUnique = jest.fn().mockResolvedValue({
      id: 'u1',
      email: 'a@b.co',
      fullName: 'An',
      role: 'STAFF',
      passwordHash: hashSync('matkhau123', 4),
    });

    const result = await makeService({ findUnique }).login({ email: 'A@B.co', password: 'matkhau123' }, 'ip');

    expect(findUnique.mock.calls[0][0].where).toEqual({ email: 'a@b.co' });
    expect(result.expiresIn).toBe(3600);
    expect(result.user).toEqual({ id: 'u1', email: 'a@b.co', fullName: 'An', role: 'STAFF' });
    expect(tokens.verify(result.accessToken)).toEqual({ sub: 'u1', role: 'STAFF' });
  });

  it.each([
    ['sai email', null],
    ['sai mật khẩu', 'hash-of-other'],
  ])('login %s đều trả 401 INVALID_CREDENTIALS cùng thông báo (AC-10.2)', async (_name, hashKind) => {
    const { hashSync } = await import('bcryptjs');
    const findUnique = jest
      .fn()
      .mockResolvedValue(
        hashKind ? { id: 'u1', email: 'a@b.co', fullName: 'An', role: 'CUSTOMER', passwordHash: hashSync('khac-hoan-toan1', 4) } : null,
      );

    const error = await makeService({ findUnique })
      .login({ email: 'a@b.co', password: 'matkhau123' }, 'ip')
      .catch((e: AppException) => e);

    expect(error).toMatchObject({ code: 'INVALID_CREDENTIALS', status: 401 });
    expect((error as AppException).message).toBe('Email hoặc mật khẩu không đúng');
  });

  it('hash giả hợp lệ và cùng cost với hash thật, nên email không tồn tại cũng tốn thời gian như nhau (AC-10.2)', () => {
    // bcryptjs trả false ngay (0 ms) nếu hash không đúng 60 ký tự: kẻ tấn công đo thời gian là biết email nào có tài khoản.
    expect(DUMMY_HASH).toMatch(/^\$2[aby]\$12\$[./A-Za-z0-9]{53}$/);
    expect(getRounds(DUMMY_HASH)).toBe(BCRYPT_COST);
  });
});
