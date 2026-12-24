import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { FastifyRequest } from 'fastify';
import { jwtVerify, SignJWT } from 'jose';
import { config } from '../core/config.js';
import { ApiError, forbidden, isUuid } from '../core/errors.js';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export interface Actor {
  id: string;
  role: Role;
}

declare module 'fastify' {
  interface FastifyRequest {
    actor?: Actor;
  }
}

const ROLES: readonly string[] = ['customer', 'restaurant', 'rider', 'admin'];
const key = new TextEncoder().encode(config.jwtSecret);
const ISSUER = 'tomato-live';

export const signToken = (actor: Actor) =>
  new SignJWT({ role: actor.role })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(actor.id)
    .setIssuer(ISSUER)
    .setIssuedAt()
    .setExpirationTime('7d')
    .sign(key);

/** Riders send the same token every few seconds, so a signature already checked is remembered until it expires. */
const verified = new Map<string, { actor: Actor; expiresAt: number }>();
const MAX_VERIFIED = 10_000;

export async function verifyToken(token: string): Promise<Actor> {
  const known = verified.get(token);
  if (known && known.expiresAt > Date.now()) return known.actor;
  try {
    const { payload } = await jwtVerify(token, key, { algorithms: ['HS256'], issuer: ISSUER, requiredClaims: ['exp'] });
    if (payload.sub && isUuid(payload.sub) && ROLES.includes(payload.role as string)) {
      const actor = { id: payload.sub, role: payload.role as Role };
      if (verified.size >= MAX_VERIFIED) verified.clear();
      verified.set(token, { actor, expiresAt: payload.exp! * 1000 });
      return actor;
    }
  } catch {
    // Falls through: expired, tampered and malformed tokens all get the same answer.
  }
  throw new ApiError(401, 'UNAUTHENTICATED', 'Missing, invalid or expired token');
}

async function authenticate(req: FastifyRequest): Promise<Actor> {
  const header = req.headers.authorization;
  const token = header?.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (!token) throw new ApiError(401, 'UNAUTHENTICATED', 'Send "Authorization: Bearer <token>"');
  return (req.actor = await verifyToken(token));
}

/** onRequest hook: runs before body validation, so 401 and 403 always win over 400. */
export const requireRole =
  (...roles: Role[]) =>
  async (req: FastifyRequest) => {
    const actor = await authenticate(req);
    if (roles.length && !roles.includes(actor.role)) {
      throw forbidden(`This needs the role ${roles.join(' or ')}; you are signed in as ${actor.role}`);
    }
  };

/** onRequest hook for /riders/:id/...: a rider may act only as themselves. */
export const requireSelfRider = async (req: FastifyRequest) => {
  await requireRole('rider')(req);
  if ((req.params as { id: string }).id.toLowerCase() !== req.actor!.id) {
    throw forbidden('A rider can only act as themselves');
  }
};

/** EventSource in browsers cannot send headers, so tracking also accepts ?token=. */
export const requireTrackAuth = async (req: FastifyRequest) => {
  const token = (req.query as { token?: unknown }).token;
  if (!req.headers.authorization && typeof token === 'string') req.actor = await verifyToken(token);
  else await authenticate(req);
};

const scrypt = promisify<string, Buffer, number, Buffer>(scryptCb);

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await scrypt(password, salt, 64)).toString('hex')}`;
}

export async function passwordMatches(password: string, stored: string): Promise<boolean> {
  const [salt = '', hash = ''] = stored.split(':');
  const actual = await scrypt(password, Buffer.from(salt, 'hex'), 64);
  const expected = Buffer.from(hash, 'hex');
  return expected.length === actual.length && timingSafeEqual(actual, expected);
}
