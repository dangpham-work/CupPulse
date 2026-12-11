import { HttpStatus, Injectable } from '@nestjs/common';
import { compare, hash } from 'bcryptjs';
import { AppException } from '../../common/app-exception';
import { PrismaService } from '../../prisma/prisma.service';
import { LoginDto } from './dto/login.dto';
import { RegisterDto } from './dto/register.dto';
import { LoginThrottle } from './login-throttle';
import { TokenService, type RoleName } from './token.service';

export const BCRYPT_COST = 12; // ADR-006

export interface PublicUser {
  id: string;
  email: string;
  fullName: string;
  role: RoleName;
}

export interface LoginResult {
  accessToken: string;
  expiresIn: number;
  user: PublicUser;
}

/**
 * Băm của một chuỗi ngẫu nhiên đã bỏ đi, để so sánh khi email không tồn tại, giữ thời gian phản hồi như nhau (AC-10.2).
 * Phải là hash hợp lệ cùng BCRYPT_COST: hash sai độ dài thì bcryptjs trả về ngay và làm lộ email nào có tài khoản.
 */
export const DUMMY_HASH = '$2b$12$NVeQLjg7uMtWU46PltmC5.nRBTh9A8.LpnIPX7xepUzBLgb0y5y2O';

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tokens: TokenService,
    private readonly throttle: LoginThrottle,
  ) {}

  /** FR-09 */
  async register(dto: RegisterDto): Promise<PublicUser> {
    const email = dto.email.trim().toLowerCase();
    const passwordHash = await hash(dto.password, BCRYPT_COST);
    try {
      const user = await this.prisma.user.create({
        data: { email, passwordHash, fullName: dto.fullName.trim(), phone: dto.phone ?? null },
      });
      return toPublic(user);
    } catch (error) {
      if ((error as { code?: string }).code === 'P2002') {
        throw new AppException('EMAIL_TAKEN', 'Email đã được đăng ký', HttpStatus.CONFLICT);
      }
      throw error;
    }
  }

  /** FR-10, NFR-08 */
  async login(dto: LoginDto, ip: string): Promise<LoginResult> {
    const email = dto.email.trim().toLowerCase();
    this.throttle.start(ip, email);
    const user = await this.prisma.user.findUnique({ where: { email } });
    const ok = await compare(dto.password, user?.passwordHash ?? DUMMY_HASH);
    if (!user || !ok) {
      throw new AppException('INVALID_CREDENTIALS', 'Email hoặc mật khẩu không đúng', HttpStatus.UNAUTHORIZED);
    }
    this.throttle.succeeded(email);
    return {
      accessToken: this.tokens.sign({ sub: user.id, role: user.role }),
      expiresIn: this.tokens.expiresIn,
      user: toPublic(user),
    };
  }
}

function toPublic(user: { id: string; email: string; fullName: string; role: string }): PublicUser {
  return { id: user.id, email: user.email, fullName: user.fullName, role: user.role as RoleName };
}
