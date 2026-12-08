/**
 * @entity user
 * @holds An account: id, email and password hash.
 * @invariant email is unique
 * @invariant passwordHash never leaves the server
 */
export class User {
  id: number;
  email: string;
  passwordHash?: string;
}
