export interface SafeLogSchema<
  E extends string,
  P extends string,
  C extends string,
> {
  readonly events: ReadonlySet<E>;
  readonly phases: ReadonlySet<P>;
  readonly codes: ReadonlySet<C>;
  /** Field name to output key. Only non-negative safe integers are written. */
  readonly counts?: Readonly<Record<string, string>>;
  /** Field name to output key and the sanitizer its value has to pass. */
  readonly strings?: Readonly<
    Record<
      string,
      {
        readonly key: string;
        sanitize(value: unknown): string | undefined;
      }
    >
  >;
}

export type SafeLogWriter = (line: string) => void;

function safeCount(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0
    ? value
    : undefined;
}

function writeStderr(line: string): void {
  process.stderr.write(line);
}

/**
 * Creates a logger that writes one JSON line per event and never writes a
 * value the schema does not allow. Keys come out as `event`, `code`, `phase`,
 * then the schema's strings, then its counts, each in schema order.
 */
export function createAllowlistLogger<
  E extends string,
  P extends string,
  C extends string,
>(
  schema: SafeLogSchema<E, P, C>,
  write: SafeLogWriter = writeStderr,
): {
  log(
    event: E,
    fields?: { code?: C; phase?: P } & Record<string, unknown>,
  ): void;
} {
  const strings = Object.entries(schema.strings ?? {});
  const counts = Object.entries(schema.counts ?? {});

  return Object.freeze({
    log(
      event: E,
      fields: { code?: C; phase?: P } & Record<string, unknown> = {},
    ): void {
      if (!schema.events.has(event)) {
        return;
      }

      const entry: Record<string, string | number> = { event };
      if (fields.code !== undefined && schema.codes.has(fields.code)) {
        entry.code = fields.code;
      }
      if (fields.phase !== undefined && schema.phases.has(fields.phase)) {
        entry.phase = fields.phase;
      }
      for (const [field, rule] of strings) {
        const value = rule.sanitize(fields[field]);
        if (value !== undefined) {
          entry[rule.key] = value;
        }
      }
      for (const [field, key] of counts) {
        const value = safeCount(fields[field]);
        if (value !== undefined) {
          entry[key] = value;
        }
      }

      try {
        write(`${JSON.stringify(entry)}\n`);
      } catch {
        // Logging must never interrupt protocol handling or shutdown.
      }
    },
  });
}
