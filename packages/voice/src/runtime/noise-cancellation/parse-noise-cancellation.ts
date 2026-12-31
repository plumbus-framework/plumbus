import { PlumbusError, ErrorCode } from '@plumbus/core/errors';
import { z } from '@plumbus/core/zod';
import type {
  NoiseCancellationEngine,
  NoiseCancellationModel,
  NoiseCancellationPlacement,
  ResolvedNoiseCancellation,
  SerializedNoiseCancellation,
} from '../../types/noise-cancellation.js';
import {
  NoiseCancellationEngine as Engine,
  NoiseCancellationModel as Model,
  NoiseCancellationPlacement as Placement,
} from '../../types/noise-cancellation.js';

function enumParser<T extends Record<string, string>>(field: string, values: T) {
  const schema = z.nativeEnum(values);
  return (value: unknown) => {
    const result = schema.safeParse(value);
    if (!result.success) {
      throw new PlumbusError(
        ErrorCode.Validation,
        `noiseCancellation.${field} must be one of: ${Object.values(values).join(', ')}`,
      );
    }
    return result.data;
  };
}

const parsePlacement = enumParser('placement', Placement);
const parseEngine = enumParser('engine', Engine);
const parseModel = enumParser('model', Model);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateEnginePlacement(
  placement: Exclude<NoiseCancellationPlacement, 'off'>,
  engine: NoiseCancellationEngine,
  model: NoiseCancellationModel,
): void {
  if (engine === Engine.Dtln && placement === Placement.Client) {
    throw new PlumbusError(
      ErrorCode.Validation,
      'noiseCancellation.engine "dtln" is only supported with placement "agent"',
    );
  }

  if (engine === Engine.Krisp && model === Model.Lite) {
    throw new PlumbusError(
      ErrorCode.Validation,
      'noiseCancellation.model "lite" is not valid for engine "krisp"',
    );
  }

  if (engine === Engine.Dtln && model !== Model.Standard) {
    throw new PlumbusError(
      ErrorCode.Validation,
      'noiseCancellation.engine "dtln" only supports model "standard"',
    );
  }
}

export function parseNoiseCancellation(raw: unknown): ResolvedNoiseCancellation {
  if (raw === undefined || raw === null) {
    return {
      placement: Placement.Off,
      engine: 'none',
      model: null,
      active: false,
    };
  }

  if (!isRecord(raw)) {
    throw new PlumbusError(ErrorCode.Validation, 'noiseCancellation must be an object');
  }

  const placement = parsePlacement(raw.placement);
  if (placement === Placement.Off) {
    return {
      placement: Placement.Off,
      engine: 'none',
      model: null,
      dtlnModelDir: undefined,
      active: false,
    };
  }

  const engine = raw.engine === undefined ? Engine.Krisp : parseEngine(raw.engine);
  const defaultModel = engine === Engine.Krisp ? Model.Bvc : Model.Standard;
  const model = raw.model === undefined ? defaultModel : parseModel(raw.model);

  validateEnginePlacement(placement, engine, model);

  const dtlnModelDir =
    typeof raw.dtlnModelDir === 'string' && raw.dtlnModelDir.length > 0
      ? raw.dtlnModelDir
      : undefined;

  return {
    placement,
    engine,
    model,
    dtlnModelDir,
    active: true,
  };
}

export function readNoiseCancellationFromTransportOptions(
  options?: Record<string, unknown>,
): ResolvedNoiseCancellation {
  return parseNoiseCancellation(options?.noiseCancellation);
}

export function serializeNoiseCancellation(
  resolved: ResolvedNoiseCancellation,
): SerializedNoiseCancellation {
  return {
    placement: resolved.placement,
    engine: resolved.engine,
    model: resolved.model,
  };
}

export function assertExclusiveNoiseCancellation(
  transportResolved: ResolvedNoiseCancellation,
  sessionOverride?: ResolvedNoiseCancellation,
): void {
  if (
    transportResolved.active &&
    sessionOverride?.active &&
    transportResolved.placement !== sessionOverride.placement
  ) {
    throw new PlumbusError(
      ErrorCode.Validation,
      'noiseCancellation client and agent placements cannot both be active for one voice session',
    );
  }
  if (sessionOverride?.placement === Placement.Client && sessionOverride.engine === Engine.Dtln) {
    throw new PlumbusError(
      ErrorCode.Validation,
      'noiseCancellation client placement does not support engine "dtln"',
    );
  }
}
