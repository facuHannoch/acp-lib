/** UTF-8 bytes of JSON.stringify(stored text), including quotes and escapes.
 * Mixed text uses the same newline-joined projection as plain messages. */
export const MAX_INPUT_ENCODED_BYTES = 256 * 1024;

/** Raw UTF-8 limits independent of conversation admission. */
export const REMINDER_TEXT_MAX_BYTES = 8 * 1024;
export const TIMELINE_FIELD_MAX_BYTES = 8 * 1024;

/** @deprecated Transitional bound for legacy callers until their M2/M3 migration. */
export const SESSION_INPUT_MAX_BYTES = 8 * 1024;

/** Fixed at executable open. Take the oldest pending item even if over the
 * raw UTF-8 allowance, then stop before either limit would be exceeded. */
export interface IntakeLimit {
  readonly maxTakenTextBytes: number;
  readonly maxTakenItems: number;
}

/** Archive tools and direct storage opens without model sizing use this allowance. */
export const LEGACY_INTAKE_LIMITS: IntakeLimit = { maxTakenTextBytes: 8 * 1024, maxTakenItems: 16 };
