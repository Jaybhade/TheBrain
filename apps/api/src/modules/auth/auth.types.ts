import type { User } from '@thebrain/types';

/** The persisted user record — `User` plus the secret never sent to clients. */
export interface UserRecord extends User {
  passwordHash: string;
}
