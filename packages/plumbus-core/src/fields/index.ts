// ── Fields Module ──
// Field constructor factory for entity definitions.
// Provides field.string(), field.number(), field.bigint(), field.enum(), field.relation(), etc.
//
// Key exports: field (namespace object with typed constructors)

import type { FieldClassification, RelationType } from '../types/enums.js';
import type {
  BaseFieldOptions,
  BooleanFieldDescriptor,
  DecimalFieldDescriptor,
  EnumFieldDescriptor,
  IdFieldDescriptor,
  JsonFieldDescriptor,
  NumberFieldDescriptor,
  RelationFieldDescriptor,
  StringFieldDescriptor,
  TimestampFieldDescriptor,
} from '../types/fields.js';
import { assertDecimalSize } from './exact-decimal.js';

export {
  type DecimalSize,
  decimalString,
  exactDecimalFields,
  requireDecimal,
  sumDecimals,
} from './exact-decimal.js';

/** Options of `field.decimal`; `precision` and `scale` go together. */
export interface DecimalFieldOptions extends BaseFieldOptions {
  precision?: number;
  scale?: number;
}

function opts(o?: BaseFieldOptions): BaseFieldOptions {
  return o ?? {};
}

export const field = {
  id(options?: BaseFieldOptions): IdFieldDescriptor {
    return { type: 'id', options: opts(options) };
  },

  string(options?: BaseFieldOptions): StringFieldDescriptor {
    return { type: 'string', options: opts(options) };
  },

  number(options?: BaseFieldOptions): NumberFieldDescriptor {
    return { type: 'number', options: opts(options) };
  },

  /**
   * 64-bit integer stored as PostgreSQL `bigint`, read and written as a JS number.
   * Values must be safe integers (±2^53 − 1). Prefer this over `number()` for
   * amounts in minor units (cents) and totals, or `decimal({ precision, scale })` for exact
   * values with decimals; never store money in a plain `decimal()`, which is floating point.
   */
  bigint(options?: BaseFieldOptions): NumberFieldDescriptor {
    return { type: 'number', options: opts(options), size: 'bigint' };
  },

  /**
   * With `precision` and `scale`: an exact `NUMERIC(precision, scale)`, read and written as a
   * string (`'19.99'`). A value that does not fit is refused, never rounded. Use it for prices,
   * rates and quantities.
   *
   * Without them: a floating-point `double precision` number, which loses digits.
   */
  decimal(options?: DecimalFieldOptions): DecimalFieldDescriptor {
    const { precision, scale, ...rest } = options ?? {};
    if (precision === undefined && scale === undefined) {
      return { type: 'decimal', options: rest };
    }
    assertDecimalSize({ precision, scale });
    return { type: 'decimal', options: rest, precision, scale };
  },

  boolean(options?: BaseFieldOptions): BooleanFieldDescriptor {
    return { type: 'boolean', options: opts(options) };
  },

  timestamp(options?: BaseFieldOptions): TimestampFieldDescriptor {
    return { type: 'timestamp', options: opts(options) };
  },

  json(options?: BaseFieldOptions): JsonFieldDescriptor {
    return { type: 'json', options: opts(options) };
  },

  enum(values: readonly string[], options?: BaseFieldOptions): EnumFieldDescriptor {
    if (!values || values.length === 0) {
      throw new Error('Enum field requires at least one value');
    }
    return { type: 'enum', values, options: opts(options) };
  },

  relation(config: {
    entity: string;
    type: RelationType;
    classification?: FieldClassification;
    optional?: boolean;
  }): RelationFieldDescriptor {
    if (!config.entity) {
      throw new Error('Relation field requires an entity name');
    }
    return {
      type: 'relation',
      entity: config.entity,
      relationType: config.type,
      options: {
        classification: config.classification,
        optional: config.optional,
      },
    };
  },
} as const;
