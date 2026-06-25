import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import type {
  AuthResult,
  AuthTokens,
  JwtPayload,
  LoginRequest,
  RegisterRequest,
  User,
} from '@thebrain/types';
import { env } from '../../config/env.js';
import { ApiError } from '../../shared/http/api-error.js';
import { authRepository } from './auth.repository.js';
import type { UserRecord } from './auth.types.js';

const SALT_ROUNDS = 12;

function toPublicUser(record: UserRecord): User {
  const { passwordHash: _passwordHash, ...user } = record;
  return user;
}

function issueTokens(user: User): AuthTokens {
  const payload: JwtPayload = { sub: user.id, email: user.email, role: user.role };
  const accessToken = jwt.sign(payload, env.JWT_ACCESS_SECRET, { expiresIn: env.JWT_ACCESS_TTL });
  const refreshToken = jwt.sign({ sub: user.id }, env.JWT_REFRESH_SECRET, {
    expiresIn: env.JWT_REFRESH_TTL,
  });
  return { accessToken, refreshToken, expiresIn: env.JWT_ACCESS_TTL };
}

export const authService = {
  async register(input: RegisterRequest): Promise<AuthResult> {
    const existing = await authRepository.findByEmail(input.email);
    if (existing) throw ApiError.conflict('Email already registered');

    const passwordHash = await bcrypt.hash(input.password, SALT_ROUNDS);
    const record = await authRepository.create({
      email: input.email,
      displayName: input.displayName,
      passwordHash,
    });

    const user = toPublicUser(record);
    return { user, tokens: issueTokens(user) };
  },

  async login(input: LoginRequest): Promise<AuthResult> {
    const record = await authRepository.findByEmail(input.email);
    if (!record) throw ApiError.unauthorized('Invalid credentials');

    const valid = await bcrypt.compare(input.password, record.passwordHash);
    if (!valid) throw ApiError.unauthorized('Invalid credentials');

    const user = toPublicUser(record);
    return { user, tokens: issueTokens(user) };
  },

  async refresh(refreshToken: string): Promise<AuthResult> {
    let sub: string;
    try {
      const decoded = jwt.verify(refreshToken, env.JWT_REFRESH_SECRET) as { sub: string };
      sub = decoded.sub;
    } catch {
      throw ApiError.unauthorized('Invalid refresh token');
    }

    const record = await authRepository.findById(sub);
    if (!record) throw ApiError.unauthorized('Invalid refresh token');

    const user = toPublicUser(record);
    return { user, tokens: issueTokens(user) };
  },

  verifyAccessToken(token: string): JwtPayload {
    try {
      return jwt.verify(token, env.JWT_ACCESS_SECRET) as JwtPayload;
    } catch {
      throw ApiError.unauthorized('Invalid or expired token');
    }
  },

  async me(userId: string): Promise<User> {
    const record = await authRepository.findById(userId);
    if (!record) throw ApiError.notFound('User not found');
    return toPublicUser(record);
  },
};
