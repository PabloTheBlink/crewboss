/**
 * Users, roles, API token hashing/constant-time verification, and identity validation.
 *
 * Roles form a strict hierarchy: read < operator < owner.
 * API tokens are 32-byte random secrets stored only as SHA-256 hashes and verified
 * in constant time with crypto.timingSafeEqual.
 */
import crypto from 'node:crypto';

export const ROLES = ['read', 'operator', 'owner'];
export const ROLE_RANK = Object.freeze({ read: 0, operator: 1, owner: 2 });

export const USER_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N}._@-]{0,79}$/u;
export const IDENTITY_RE = /^([a-z0-9][a-z0-9_-]*):([^\r\n\t]+)$/;
const HASH_PREFIX = 'sha256:';
const HEX_64_RE = /^[0-9a-f]{64}$/;

/** True when `userRole` meets or exceeds `requiredRole`. */
export function hasRole(userRole, requiredRole) {
  if (!(userRole in ROLE_RANK) || !(requiredRole in ROLE_RANK)) return false;
  return ROLE_RANK[userRole] >= ROLE_RANK[requiredRole];
}

/**
 * Resolve the minimum role required for a registry operation.
 * Explicit `op.role` wins; otherwise derived from `annotations.readOnlyHint`
 * (`true` -> `read`, `false` -> `operator`). Throws if neither is valid.
 */
export function operationRole(op) {
  if (!op || typeof op !== 'object') throw new Error('operation must be an object');
  if (op.role !== undefined) {
    if (!ROLES.includes(op.role)) {
      throw new Error(`operation '${op.mcp ?? op.name}' has invalid role '${op.role}'`);
    }
    return op.role;
  }
  if (op.annotations && typeof op.annotations.readOnlyHint === 'boolean') {
    return op.annotations.readOnlyHint ? 'read' : 'operator';
  }
  throw new Error(`operation '${op.mcp ?? op.name}' has no resolvable role`);
}

/** Validate a user name (nonempty, URL-safe, at most 80 characters). */
export function validateUserName(name) {
  if (typeof name !== 'string' || !USER_NAME_RE.test(name.trim()) || name !== name.trim()) {
    throw new Error('user name must be 1..80 characters (letters, digits, ., _, @, -; no spaces)');
  }
  return name;
}

/** Validate a role name. */
export function validateRole(role) {
  if (typeof role !== 'string' || !ROLES.includes(role)) {
    throw new Error(`role must be one of ${ROLES.join(', ')}`);
  }
  return role;
}

/** Validate an external identity `<provider>:<id>`. */
export function validateIdentity(identity) {
  if (typeof identity !== 'string' || identity !== identity.trim() || identity.length > 255) {
    throw new Error('identity must be "<provider>:<id>" (at most 255 characters, no leading/trailing spaces)');
  }
  const match = IDENTITY_RE.exec(identity);
  if (!match || !match[2].trim()) {
    throw new Error('identity must be "<provider>:<id>" with a lowercase provider name and nonempty id');
  }
  return identity;
}

/** Generate a 32-byte cryptographically random API token encoded as base64url. */
export function generateApiToken() {
  return crypto.randomBytes(32).toString('base64url');
}

/** Hash an API token for storage as `sha256:<hex>`. */
export function hashToken(token) {
  if (typeof token !== 'string' || !token) throw new Error('token must be a nonempty string');
  return `${HASH_PREFIX}${crypto.createHash('sha256').update(token, 'utf8').digest('hex')}`;
}

/** Constant-time verification of a plaintext token against a stored `sha256:<hex>` hash. */
export function verifyTokenHash(token, storedHash) {
  if (typeof token !== 'string' || !token || typeof storedHash !== 'string') return false;
  if (!storedHash.startsWith(HASH_PREFIX)) return false;
  const hex = storedHash.slice(HASH_PREFIX.length);
  if (!HEX_64_RE.test(hex)) return false;
  const givenDigest = crypto.createHash('sha256').update(token, 'utf8').digest();
  const storedDigest = Buffer.from(hex, 'hex');
  return givenDigest.length === storedDigest.length && crypto.timingSafeEqual(givenDigest, storedDigest);
}

/** True only when a TCP peer IP address is loopback (IPv4 127.0.0.0/8, IPv6 ::1, or IPv4-mapped loopback). */
export function isLoopbackAddress(remoteAddress) {
  if (typeof remoteAddress !== 'string' || !remoteAddress) return false;
  const addr = remoteAddress.trim().toLowerCase();
  if (addr === '::1') return true;
  return /^(?:::ffff:)?127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/.test(addr);
}

/** Default actor for local CLI/MCP processes (filesystem access equals owner). */
export function localOwnerActor(env = process.env) {
  const user = typeof env?.USER === 'string' && env.USER.trim() ? env.USER.trim() : 'local';
  return {
    name: user,
    role: 'owner',
    identities: [],
    auth: 'local',
    authenticated: false,
  };
}
