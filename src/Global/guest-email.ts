// Synthetic guest identities made by the storefront (utils/guestCustomer.js
// in the frontend). Both formats it has ever generated:
//   guest<ms timestamp><0-999>@tahamsbd.com   (old)
//   guest-<uuid>@tahamsbd.com                  (new, unguessable)
// They can never log in, so they never become staff (staff.service), and a
// guest's cart is reachable by its email alone (cart-owner.guard).
export const GUEST_EMAIL = /^guest(\d+|-[0-9a-f]{8}(-?[0-9a-f]{4}){3}-?[0-9a-f]{12})@tahamsbd\.com$/i;

export const isGuestEmail = (email: unknown): boolean =>
  typeof email === 'string' && GUEST_EMAIL.test(email.trim());
