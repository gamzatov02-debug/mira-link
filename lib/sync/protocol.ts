import type {Command} from '../domain/engine';
import type {State} from '../domain/model';

/** Server revisions are independent from State.revision, which resets in a demo. */
export type SyncSnapshot = {
  roomId: string;
  revision: number;
  epoch: string;
  state: State;
};

export type SyncIdentitySnapshot = SyncSnapshot & {principalId: string};

export type SyncCommandRequest = {
  commandId: string;
  expectedRevision: number;
  epoch: string;
  command: Command;
};

export type SyncCommandResponse = SyncIdentitySnapshot & {
  commandId: string;
  result: unknown;
  replayed: boolean;
};

export type SyncErrorBody = {
  error: {code: string; message: string};
  snapshot?: SyncSnapshot;
  principalId?: string;
};

export type SyncStatus = {
  mode: 'local' | 'server' | 'invalid';
  phase: 'connecting' | 'synced' | 'pending' | 'offline' | 'error';
  ready: boolean;
  pending: boolean;
  message: string;
  retryable: boolean;
  errorCode?: string;
  roomId?: string;
  revision?: number;
};
