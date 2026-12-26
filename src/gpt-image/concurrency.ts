import { Semaphore } from "../shared/semaphore.ts";

export { Semaphore };

export const PAID_CALL_MAX_PENDING = 8;

export const processPaidCallGate = new Semaphore(
  1,
  PAID_CALL_MAX_PENDING,
  "Too many paid image requests are already queued",
);
