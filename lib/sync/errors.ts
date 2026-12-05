import type {SyncSnapshot} from './protocol';

/** Safe, public errors. Storage exceptions must never be returned to browsers. */
export class SyncError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly snapshot?: SyncSnapshot,
  ) {
    super(message);
    this.name = 'SyncError';
  }
}
