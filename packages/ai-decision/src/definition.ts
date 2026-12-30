/** Named decision contracts and registration, using the shared question validator. */
import { z } from '@plumbus/core/zod';
import { DecisionProviderError } from './errors/index.js';
import type { DecisionDefinition, DecisionQuestions } from './types.js';
import { prepareDecisionQuestions } from './validation.js';

const DefinitionSchema = z.object({
  name: z.string().trim().min(1).max(256),
  description: z.string().max(8192).optional(),
  domain: z.string().trim().min(1).max(256).optional(),
  state: z.instanceof(z.ZodType).optional(),
  provider: z.string().trim().min(1).max(256).optional(),
  model: z.string().trim().min(1).max(256).optional(),
});

const validatedDefinitions = new WeakSet<DecisionDefinition>();

export function isValidatedDefinition(value: unknown): value is DecisionDefinition {
  return (
    value !== null &&
    typeof value === 'object' &&
    validatedDefinitions.has(value as DecisionDefinition)
  );
}

export function defineDecision<const Q extends DecisionQuestions>(
  input: Omit<DecisionDefinition<Q>, 'kind'>,
): DecisionDefinition<Q> {
  if (isValidatedDefinition(input)) {
    return input as DecisionDefinition<Q>;
  }
  const parsed = DefinitionSchema.safeParse(input);
  if (!parsed.success)
    throw new DecisionProviderError('decision', 'invalid_request', 'Invalid decision definition');
  const { questions } = prepareDecisionQuestions(input.questions, 'decision', true);
  const definition = Object.freeze({
    ...parsed.data,
    kind: 'decision' as const,
    questions,
  }) as DecisionDefinition<Q>;
  validatedDefinitions.add(definition);
  return definition;
}

export class DecisionRegistry {
  private readonly definitions = new Map<string, DecisionDefinition>();

  register(definition: DecisionDefinition): void {
    const validated = defineDecision(definition);
    if (this.definitions.has(validated.name))
      throw new DecisionProviderError(
        'decision',
        'configuration',
        `Duplicate decision: ${validated.name}`,
      );
    this.definitions.set(validated.name, validated);
  }

  get(name: string): DecisionDefinition {
    const definition = this.definitions.get(name);
    if (!definition)
      throw new DecisionProviderError('decision', 'configuration', `Unknown decision: ${name}`);
    return definition;
  }

  has(name: string): boolean {
    return this.definitions.has(name);
  }

  getAll(): DecisionDefinition[] {
    return [...this.definitions.values()];
  }
}
