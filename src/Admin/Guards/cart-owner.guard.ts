import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { RbacService } from 'src/Rbac/rbac.service';
import { verifyFirebaseIdToken } from '../Services/firebase-admin.config';
import { isGuestEmail } from 'src/Global/guest-email';

// Carts are keyed by email, so "which cart" must never come from the query
// string alone: anyone who knows a customer's email could read their cart,
// or (merge-guest-cart) move it into their own account.
//
// Two kinds of cart owner:
// - a real account: must send a backend JWT or a Firebase ID token, and
//   may only touch the email that token proves;
// - a guest: has no login, only the synthetic email this browser made up
//   (utils/guestCustomer.js). New ones are `guest-<uuid>@tahamsbd.com`, so
//   the email itself is the unguessable secret, the same way the order
//   tracking token is.
//
// This guard only proves identity. It sets req.provenEmail (lowercased) when
// a token verifies and leaves it null when none is sent; each route then
// applies the rule with assertCartOwner / requireProvenEmail below.
@Injectable()
export class CartOwnerGuard implements CanActivate {
  constructor(
    private readonly jwtService: JwtService,
    private readonly rbac: RbacService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const authHeader: string | undefined = req.headers?.authorization;
    const token = authHeader?.startsWith('Bearer ')
      ? authHeader.slice(7)
      : null;

    req.provenEmail = null;
    if (!token) return true;

    try {
      const payload = await this.jwtService.verifyAsync(token);
      // logged out / suspended / issued before an access change
      await this.rbac.validateTokenPayload(payload);
      req.provenEmail = normalizeEmail(payload.email);
      if (req.provenEmail) return true;
    } catch {
      // Not a valid backend JWT - try it as a Firebase ID token.
    }

    try {
      const decoded = await verifyFirebaseIdToken(token);
      req.provenEmail = normalizeEmail(decoded.email);
    } catch {
      req.provenEmail = null;
    }
    if (!req.provenEmail) {
      // A token was sent but proves nothing: say so, rather than quietly
      // treating the caller as a guest.
      throw new UnauthorizedException('Invalid or expired token');
    }
    return true;
  }
}

export const normalizeEmail = (email: unknown): string | null =>
  typeof email === 'string' && email.trim()
    ? email.trim().toLowerCase()
    : null;

// Both formats the storefront has ever generated - see src/Global/guest-email.
export const isGuestCartEmail = (email: unknown): boolean =>
  isGuestEmail(email);

// The caller may use this email's cart: it is a guest cart, or the caller
// proved they own it.
export const assertCartOwner = (req: any, email: unknown) => {
  const wanted = normalizeEmail(email);
  if (!wanted) throw new ForbiddenException('Forbidden');
  if (isGuestCartEmail(wanted)) return;
  if (!req.provenEmail) {
    throw new UnauthorizedException('Sign in to see this cart');
  }
  if (req.provenEmail !== wanted) {
    throw new ForbiddenException('Forbidden');
  }
};

export const requireProvenEmail = (req: any): string => {
  if (!req.provenEmail) {
    throw new UnauthorizedException('Sign in first');
  }
  return req.provenEmail;
};
