import {createSyncHandlers} from '@/lib/sync/http';
import {getSyncRepository} from '@/lib/sync/runtime';

export const dynamic = 'force-dynamic';
export const {POST} = createSyncHandlers(getSyncRepository);
