export const ASTRA_BOOKING_TOOL = "astrachat_book_appointment";
export const ASTRA_CANCEL_TOOL = "astrachat_cancel_appointment";
export const ASTRA_RESCHEDULE_TOOL = "astrachat_reschedule_appointment";
export const ASTRA_CONFIRM_TOOL = "astrachat_confirm_appointment";

export const ASTRA_EXPLICIT_WRITE_TOOLS: ReadonlySet<string> = new Set([
  ASTRA_BOOKING_TOOL,
  ASTRA_CANCEL_TOOL,
  ASTRA_RESCHEDULE_TOOL,
  ASTRA_CONFIRM_TOOL,
]);
