import {z} from 'zod';
import type {Command} from '../domain/engine';
import type {SyncCommandRequest} from './protocol';
import {SyncError} from './errors';

const id = z.string().min(1).max(160);
const text = z.string().max(2000);
const amount = z.number().int().min(0).max(100_000_000);
const rate = z.number().finite().min(0).max(1);
const tableId = z.number().int().min(1).max(100_000);
const actor = z.object({authContextId: id, shiftId: id, employeeId: id, venueId: id}).strict();
const cart = z.array(z.object({
  productId: id, quantity: z.number().int().min(1).max(99),
  modifierIds: z.array(id).max(30), comment: text,
}).strict()).max(100);
const source = z.enum(['pos', 'payment']);
const at = z.string().datetime({offset: true}).optional();
const staffOrder = {
  tableId, waiterId: id.optional(), guestId: id.optional(), guestName: z.string().max(60).optional(),
  expectedSessionId: id.nullable(), items: cart, key: id, actor: actor.optional(),
};
const callStatus = {
  id, role: z.enum(['waiter', 'admin']), status: z.enum(['accepted', 'completed']), actor: actor.optional(),
};

// These are DEMONSTRATION capabilities, not production guest/staff permissions.
// A closed room deliberately retains the original full-cycle demo operations.
const commands = z.discriminatedUnion('type', [
  z.object({type: z.literal('reset')}).strict(),
  z.object({type: z.literal('authenticateEmployee'), employeeId: id, venueId: id, contextId: id.optional(), at}).strict(),
  z.object({type: z.literal('logoutEmployee'), authContextId: id, confirm: z.boolean().optional()}).strict(),
  z.object({type: z.literal('selectEmployeeVenue'), authContextId: id, venueId: id}).strict(),
  z.object({type: z.literal('startShift'), authContextId: id, at}).strict(),
  z.object({type: z.literal('endShift'), authContextId: id, shiftId: id, at}).strict(),
  z.object({type: z.literal('assignShiftScope'), actorEmployeeId: id, shiftId: id, zoneIds: z.array(id).max(100), tableIds: z.array(tableId).max(1000)}).strict(),
  z.object({type: z.literal('enterTableByToken'), token: id, confirm: z.boolean().optional(), registered: z.boolean().optional()}).strict(),
  z.object({type: z.literal('staffSubmitOrder'), ...staffOrder}).strict(),
  z.object({type: z.literal('legacyDemoStaffSubmitOrder'), ...staffOrder, source: z.literal('legacy-demo')}).strict(),
  z.object({type: z.literal('setCart'), guestId: id, items: cart, expectedItems: cart}).strict(),
  z.object({type: z.literal('submitOrder'), guestId: id, key: id, expectedItems: cart}).strict(),
  z.object({type: z.literal('posStatus'), orderId: id, status: z.enum(['accepted', 'in_progress', 'ready', 'served', 'completed', 'error', 'submitted']), actor: actor.optional()}).strict(),
  z.object({type: z.literal('createStaffCall'), guestId: id.optional(), callType: z.enum(['waiter', 'admin'])}).strict(),
  z.object({type: z.literal('cancelStaffCall'), guestId: id, callId: id}).strict(),
  z.object({type: z.literal('staffCallStatus'), ...callStatus}).strict(),
  z.object({type: z.literal('legacyDemoStaffCallStatus'), ...callStatus, source: z.literal('legacy-demo')}).strict(),
  z.object({type: z.literal('createSplit'), guestId: id, mode: z.enum(['own', 'items', 'equal', 'custom', 'all']), itemIds: z.array(id).max(500).optional(), amount: amount.optional()}).strict(),
  z.object({type: z.literal('releasePart'), guestId: id, partId: id}).strict(),
  z.object({type: z.literal('createPaymentIntent'), guestId: id, partId: id, method: z.enum(['cash', 'online']), bonuses: amount.optional(), tips: amount.optional(), guestPaysCommission: z.boolean().optional()}).strict(),
  z.object({type: z.literal('confirmPayment'), id, source, actor: actor.optional()}).strict(),
  z.object({type: z.literal('failPayment'), id, source: source.optional()}).strict(),
  z.object({type: z.literal('closeSession'), sessionId: id, role: z.literal('admin')}).strict(),
  z.object({type: z.literal('forceCloseSession'), sessionId: id, role: z.literal('admin'), confirmed: z.literal(true)}).strict(),
  z.object({type: z.literal('addAdditionalTip'), guestId: id, waiterId: id, tip: amount, key: id, guestPaysCommission: z.boolean().optional()}).strict(),
  z.object({type: z.literal('setProductStopList'), id, source: z.literal('pos'), stopped: z.boolean()}).strict(),
  z.object({type: z.literal('updateProduct'), id, source: z.literal('pos'), price: amount.optional(), description: text.optional()}).strict(),
  z.object({type: z.literal('setLoyalty'), cashbackRate: rate, bonusLimit: rate}).strict(),
  z.object({type: z.literal('setCommission'), rate}).strict(),
  z.object({type: z.literal('setTipCommission'), rate}).strict(),
  z.object({type: z.literal('reassignWaiter'), tableId, waiterId: id}).strict(),
  z.object({type: z.literal('createBooking'), guestId: id.optional(), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), time: z.string().regex(/^\d{2}:\d{2}$/), guests: z.number().int().min(1).max(20), requirements: text.optional(), comment: text.optional()}).strict(),
  z.object({type: z.literal('cancelBooking'), id}).strict(),
  z.object({type: z.literal('createReview'), guestId: id, rating: z.number().int().min(1).max(5), text}).strict(),
  z.object({type: z.literal('setMarketing'), userId: id, enabled: z.boolean()}).strict(),
  z.object({type: z.literal('publishPromotion'), title: z.string().min(1).max(200), description: text.optional()}).strict(),
  z.object({type: z.literal('requestRefund'), id, role: z.literal('admin')}).strict(),
  z.object({type: z.literal('confirmRefund'), id, source}).strict(),
  z.object({type: z.literal('rentPowerbank'), guestId: id.optional()}).strict(),
  z.object({type: z.literal('returnPowerbank'), id}).strict(),
  z.object({type: z.literal('createDelivery'), guestId: id.optional(), address: text, items: text}).strict(),
  z.object({type: z.literal('favorite'), id}).strict(),
  z.object({type: z.literal('setSimulator'), delay: z.number().int().min(0).max(5000), posError: z.boolean()}).strict(),
]);

const requestSchema = z.object({
  commandId: z.string().uuid(),
  expectedRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 1),
  epoch: z.string().uuid(),
  command: commands,
}).strict();

export function parseSyncCommand(value: unknown): SyncCommandRequest {
  const parsed = requestSchema.safeParse(value);
  if (!parsed.success) throw new SyncError(400, 'INVALID_COMMAND', 'Некорректная команда синхронизации. Обновите страницу и повторите действие.');
  return parsed.data as SyncCommandRequest;
}

/** Object key order is not part of command identity. Revision is only a CAS precondition. */
export function canonicalCommand(command: Command, epoch: string): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)
        .sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
    }
    return value;
  };
  return JSON.stringify(canonical({command, epoch}));
}
