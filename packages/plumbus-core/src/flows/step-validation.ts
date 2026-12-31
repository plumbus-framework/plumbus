import { z } from 'zod';
import { DataValidationError } from '../errors/index.js';
import type { FlowDefinition, FlowStep } from '../types/flow.js';

const stepName = z.string().trim().min(1);

/** Names are persisted as execution pointers and must resolve to exactly one step. */
export function validateFlowSteps(flow: Pick<FlowDefinition, 'name' | 'steps'>) {
  const byName = new Map<string, FlowStep>();
  for (const [index, step] of flow.steps.entries()) {
    if (!stepName.safeParse(step?.name).success) {
      throw new DataValidationError(
        `Flow "${flow.name}": step name at index ${index} must be nonblank`,
        {
          field: `steps[${index}].name`,
        },
      );
    }
    if (byName.has(step.name)) {
      throw new DataValidationError(`Flow "${flow.name}": duplicate step name "${step.name}"`, {
        field: `steps[${index}].name`,
      });
    }
    byName.set(step.name, step);
  }

  // Parallel execution joins immediate results. It cannot persist a separate
  // wait, successor or nested fan-out for each branch.
  for (const step of flow.steps) {
    if (step.type !== 'parallel') continue;
    for (const name of step.branches) {
      const target = byName.get(name);
      if (target?.type !== 'capability' && target?.type !== 'eventEmit') {
        throw new DataValidationError(
          `Flow "${flow.name}": parallel step "${step.name}" requires branch "${name}" to name a capability or eventEmit step`,
          { flowName: flow.name, step: step.name, branch: name },
        );
      }
    }
  }
  return byName;
}
