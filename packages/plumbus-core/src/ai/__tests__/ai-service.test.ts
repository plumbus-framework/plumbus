import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { definePrompt } from '../../define/definePrompt.js';
import type { AICostContext } from '../../types/context.js';
import { createAIService, singleProviderConfig } from '../ai-service.js';
import type { AICostRecord, AICostRecordInput, CostTracker } from '../cost-tracker.js';
import { createCostTracker } from '../cost-tracker.js';
import { createExplainabilityTracker } from '../explainability.js';
import { PromptRegistry } from '../prompt-registry.js';
import { type AIProviderAdapter, createOpenAIAdapter, type ProviderRequest } from '../provider.js';
import { createInMemoryVectorStore, createRAGPipeline } from '../rag/pipeline.js';
import { AIIncompleteOutputError, AIRefusalError } from '../refusal.js';
import { createMockProvider } from './provider.test.js';

describe('AI Service (ctx.ai)', () => {
  function setupService(opts?: {
    promptRegistry?: boolean;
    costTracker?: boolean;
    explainability?: boolean;
    rag?: boolean;
    strictStructuredOutputs?: boolean;
  }) {
    const provider = createMockProvider({
      complete: vi.fn(async () => ({
        content: '{"result":"hello"}',
        model: 'mock-model',
        usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
        finishReason: 'stop',
      })),
      embed: vi.fn(async (req) => ({
        embeddings: req.texts.map(() => [0.1, 0.2, 0.3]),
        model: 'mock-embed',
        usage: { totalTokens: 5 },
        cost: 0,
      })),
    });

    const promptRegistry = opts?.promptRegistry ? new PromptRegistry() : undefined;
    const costTracker = opts?.costTracker ? createCostTracker() : undefined;
    const explainability = opts?.explainability ? createExplainabilityTracker() : undefined;

    let ragPipeline: ReturnType<typeof createRAGPipeline> | undefined;
    if (opts?.rag) {
      const vectorStore = createInMemoryVectorStore();
      ragPipeline = createRAGPipeline({ provider, vectorStore });
    }

    const service = createAIService(
      singleProviderConfig(provider, {
        promptRegistry,
        costTracker,
        ragPipeline,
        defaultModel: 'mock-model',
        enableStrictStructuredOutputs: opts?.strictStructuredOutputs,
        budget: { tenantId: 't1', actor: 'user1' },
      }),
    );

    return { service, provider, promptRegistry, costTracker, explainability };
  }

  describe('generate', () => {
    it('generates a response with raw prompt', async () => {
      const { service } = setupService();
      const result = await service.generate({
        prompt: 'Say hello',
        input: {},
      });

      expect(result).toBe('{"result":"hello"}');
    });

    it('uses prompt registry when available', async () => {
      const { service, promptRegistry, provider } = setupService({ promptRegistry: true });
      promptRegistry?.register(
        definePrompt({
          name: 'greet',
          description: 'Say hello to {{name}}',
          input: z.object({ name: z.string() }),
          output: z.object({ result: z.string(), language: z.string().optional() }),
        }),
      );

      const result = await service.generate({
        prompt: 'greet',
        input: { name: 'Alice' },
      });

      expect(result).toEqual({ result: 'hello' });
      expect(provider.complete).toHaveBeenCalled();
    });

    it('renders registered system prompts without duplicating substituted input', async () => {
      const { service, promptRegistry, provider } = setupService({ promptRegistry: true });
      promptRegistry?.register(
        definePrompt({
          name: 'system-greet',
          system: 'You are {{role}}.',
          description: 'Data: {{text}}',
          input: z.object({
            role: z.string(),
            text: z.string(),
            locale: z.string(),
          }),
          output: z.object({ result: z.string(), language: z.string().optional() }),
        }),
      );

      await service.generate({
        prompt: 'system-greet',
        input: { role: 'editor', text: 'hello', locale: 'en' },
      });

      expect(provider.complete).toHaveBeenCalledWith(
        expect.objectContaining({
          system: 'You are editor.',
          prompt: expect.stringContaining('Data: hello\n\nInput: {"locale":"en"}'),
        }),
      );
    });

    it('keeps system undefined for registered prompts without a system template', async () => {
      const { service, promptRegistry, provider } = setupService({ promptRegistry: true });
      promptRegistry?.register(
        definePrompt({
          name: 'no-system',
          description: 'Data: {{text}}',
          input: z.object({ text: z.string() }),
          output: z.object({ result: z.string(), language: z.string().optional() }),
        }),
      );

      await service.generate({
        prompt: 'no-system',
        input: { text: 'hello' },
      });

      expect(provider.complete).toHaveBeenCalledWith(
        expect.objectContaining({
          system: undefined,
          prompt: expect.stringContaining('Data: hello'),
        }),
      );
    });

    it('can omit unsubstituted input when a prompt renders the complete user message', async () => {
      const { service, promptRegistry, provider } = setupService({ promptRegistry: true });
      promptRegistry?.register(
        definePrompt({
          name: 'complete-user-message',
          system: '{{systemInstructions}}',
          description: '{{userPrompt}}',
          input: z.object({
            systemInstructions: z.string(),
            userPrompt: z.string(),
            sourceText: z.string(),
          }),
          output: z.object({ result: z.string(), language: z.string().optional() }),
          appendUnsubstitutedInput: false,
        }),
      );

      await service.generate({
        prompt: 'complete-user-message',
        input: {
          systemInstructions: 'System text',
          userPrompt: 'User text',
          sourceText: 'raw source',
        },
      });

      expect(provider.complete).toHaveBeenCalledWith(
        expect.objectContaining({
          system: 'System text',
          prompt: expect.stringContaining('User text'),
        }),
      );
    });

    it('inserts prompt values literally so $-patterns do not reshape the template', async () => {
      const { service, promptRegistry, provider } = setupService({ promptRegistry: true });
      promptRegistry?.register(
        definePrompt({
          name: 'dollar-slots',
          description: '## Head\n{{slot}}\n## Tail\n{{later}}',
          input: z.object({ slot: z.string(), later: z.string() }),
          output: z.object({ result: z.string(), language: z.string().optional() }),
          appendUnsubstitutedInput: false,
        }),
      );

      await service.generate({
        prompt: 'dollar-slots',
        input: { slot: "Appendix $'", later: 'ONCE' },
      });

      const prompt = String(vi.mocked(provider.complete).mock.calls[0]?.[0]?.prompt ?? '');
      expect(prompt).toContain("## Head\nAppendix $'\n## Tail\nONCE");
      expect(prompt.split('## Head').length - 1).toBe(1);
      expect(prompt.split('ONCE').length - 1).toBe(1);
    });

    it('does not expand {{otherKey}} that appears inside a substituted value', async () => {
      const { service, promptRegistry, provider } = setupService({ promptRegistry: true });
      promptRegistry?.register(
        definePrompt({
          name: 'nested-slots',
          description: 'Outline: {{outline}}\nBody: {{body}}',
          input: z.object({ outline: z.string(), body: z.string() }),
          output: z.object({ result: z.string(), language: z.string().optional() }),
          appendUnsubstitutedInput: false,
        }),
      );

      await service.generate({
        prompt: 'nested-slots',
        input: { outline: 'Verified {{body}}', body: 'BODY_ONCE' },
      });

      const prompt = String(vi.mocked(provider.complete).mock.calls[0]?.[0]?.prompt ?? '');
      expect(prompt).toContain('Outline: Verified {{body}}\nBody: BODY_ONCE');
      expect(prompt.split('BODY_ONCE').length - 1).toBe(1);
    });

    it('passes a strict provider schema for registered JSON prompts when enabled', async () => {
      const { service, promptRegistry, provider } = setupService({
        promptRegistry: true,
        strictStructuredOutputs: true,
      });
      promptRegistry?.register(
        definePrompt({
          name: 'strict-greet',
          description: 'Say hello to {{name}} as JSON.',
          input: z.object({ name: z.string() }),
          output: z.object({ result: z.string(), language: z.string().optional() }),
        }),
      );

      await service.generate({
        prompt: 'strict-greet',
        input: { name: 'Alice' },
      });

      expect(provider.complete).toHaveBeenCalledWith(
        expect.objectContaining({
          responseFormat: 'json',
          responseSchema: expect.objectContaining({
            type: 'object',
            additionalProperties: false,
          }),
        }),
      );
    });

    it('does not add a prose JSON hint when provider schema is active', async () => {
      const { service, promptRegistry, provider } = setupService({
        promptRegistry: true,
        strictStructuredOutputs: true,
      });
      promptRegistry?.register(
        definePrompt({
          name: 'schema-only-extract',
          description: 'Extract names from {{text}}.',
          input: z.object({ text: z.string() }),
          output: z.object({ result: z.string(), language: z.string().optional() }),
          requireStrictStructuredOutputs: true,
        }),
      );

      await service.generate({
        prompt: 'schema-only-extract',
        input: { text: 'Alice and Bob' },
      });

      expect(provider.complete).toHaveBeenCalledWith(
        expect.objectContaining({
          responseFormat: 'json',
          responseSchema: expect.objectContaining({ type: 'object' }),
          prompt: expect.not.stringContaining('Respond with a valid JSON object'),
        }),
      );
    });

    it('fails required strict structured prompts when provider schema is disabled', async () => {
      const { service, promptRegistry, provider } = setupService({ promptRegistry: true });
      promptRegistry?.register(
        definePrompt({
          name: 'strict-required',
          description: 'Extract names from {{text}}.',
          input: z.object({ text: z.string() }),
          output: z.object({ names: z.array(z.string()) }),
          requireStrictStructuredOutputs: true,
        }),
      );

      await expect(
        service.generate({
          prompt: 'strict-required',
          input: { text: 'Alice and Bob' },
        }),
      ).rejects.toThrow('requires provider-side structured outputs');
      expect(provider.complete).not.toHaveBeenCalled();
    });

    it('does not pass a strict provider schema for prompt-level opt outs', async () => {
      const { service, promptRegistry, provider } = setupService({
        promptRegistry: true,
        strictStructuredOutputs: true,
      });
      promptRegistry?.register(
        definePrompt({
          name: 'legacy-json',
          description: 'Say hello as JSON.',
          input: z.object({}),
          output: z.object({ result: z.string() }),
          disableStrictStructuredOutputs: true,
        }),
      );

      await service.generate({ prompt: 'legacy-json', input: {} });

      expect(provider.complete).toHaveBeenCalledWith(
        expect.objectContaining({
          responseFormat: 'json',
          responseSchema: undefined,
        }),
      );
    });

    it('tracks cost when cost tracker is present', async () => {
      const { service, costTracker } = setupService({ costTracker: true });
      await service.generate({ prompt: 'test', input: {} });

      expect(costTracker?.getRecords()).toHaveLength(1);
      expect(costTracker?.getRecords()[0]?.operation).toBe('generate');
    });

    it('records refused status and usage for provider refusals', async () => {
      const provider = createMockProvider({
        complete: vi.fn(async () => {
          throw new AIRefusalError({
            provider: 'mock',
            model: 'mock-model',
            refusalText: 'No.',
            usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
          });
        }),
      });
      const promptRegistry = new PromptRegistry();
      promptRegistry.register(
        definePrompt({
          name: 'refused',
          description: 'Return JSON.',
          input: z.object({}),
          output: z.object({ result: z.string() }),
        }),
      );
      const costTracker = createCostTracker();
      const service = createAIService(
        singleProviderConfig(provider, {
          promptRegistry,
          costTracker,
          defaultModel: 'mock-model',
          enableStrictStructuredOutputs: true,
        }),
      );

      await expect(service.generate({ prompt: 'refused', input: {} })).rejects.toThrow(
        AIRefusalError,
      );
      expect(costTracker.getRecords()[0]).toMatchObject({
        status: 'refused',
        usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
      });
    });

    it('records incomplete status and usage for truncated structured outputs', async () => {
      const provider = createMockProvider({
        complete: vi.fn(async () => {
          throw new AIIncompleteOutputError({
            provider: 'mock',
            model: 'mock-model',
            partialText: '{"result":',
            usage: { inputTokens: 3, outputTokens: 8, totalTokens: 11 },
            finishReason: 'length',
          });
        }),
      });
      const promptRegistry = new PromptRegistry();
      promptRegistry.register(
        definePrompt({
          name: 'truncated',
          description: 'Return JSON.',
          input: z.object({}),
          output: z.object({ result: z.string() }),
        }),
      );
      const costTracker = createCostTracker();
      const service = createAIService(
        singleProviderConfig(provider, {
          promptRegistry,
          costTracker,
          defaultModel: 'mock-model',
          enableStrictStructuredOutputs: true,
        }),
      );

      await expect(service.generate({ prompt: 'truncated', input: {} })).rejects.toThrow(
        AIIncompleteOutputError,
      );
      expect(costTracker.getRecords()[0]).toMatchObject({
        status: 'incomplete',
        usage: { inputTokens: 3, outputTokens: 8, totalTokens: 11 },
      });
    });
  });

  describe('prompt assembly', () => {
    function getRequestPrompt(provider: AIProviderAdapter): string {
      const mock = provider.complete as unknown as { mock: { calls: unknown[][] } };
      const firstCall = mock.mock.calls[0];
      const req = firstCall?.[0] as { prompt?: string } | undefined;
      return req?.prompt ?? '';
    }

    it('does NOT append `Input: {...}` when every input key is consumed by a {{placeholder}}', async () => {
      const { service, promptRegistry, provider } = setupService({ promptRegistry: true });
      promptRegistry?.register(
        definePrompt({
          name: 'all-substituted',
          description: 'Hello {{name}}, you are {{age}} years old. Respond as JSON.',
          input: z.object({ name: z.string(), age: z.number() }),
          output: z.object({ result: z.string() }),
        }),
      );

      await service.generate({
        prompt: 'all-substituted',
        input: { name: 'Alice', age: 30 },
      });

      const sent = getRequestPrompt(provider);
      expect(sent).toContain('Hello Alice, you are 30 years old');
      expect(sent).not.toContain('Input: {');
      // Each substituted value should appear exactly once (no duplication)
      expect(sent.match(/Alice/g)?.length ?? 0).toBe(1);
      expect(sent.match(/\b30\b/g)?.length ?? 0).toBe(1);
    });

    it('appends only the unsubstituted keys when input has extras beyond the placeholders', async () => {
      const { service, promptRegistry, provider } = setupService({ promptRegistry: true });
      promptRegistry?.register(
        definePrompt({
          name: 'partial-substituted',
          description: 'Greet {{name}}. Respond as JSON.',
          input: z.object({ name: z.string(), context: z.string() }),
          output: z.object({ result: z.string() }),
        }),
      );

      await service.generate({
        prompt: 'partial-substituted',
        input: { name: 'Alice', context: 'morning meeting' },
      });

      const sent = getRequestPrompt(provider);
      expect(sent).toContain('Greet Alice');
      expect(sent).toContain('Input: {');
      expect(sent).toContain('"context":"morning meeting"');
      expect(sent).not.toContain('"name":"Alice"');
      // Substituted value still appears only once (in the rendered template, not in Input blob)
      expect(sent.match(/Alice/g)?.length ?? 0).toBe(1);
    });

    it('appends Input: {...} when prompt has no placeholders for any input key', async () => {
      const { service, promptRegistry, provider } = setupService({ promptRegistry: true });
      promptRegistry?.register(
        definePrompt({
          name: 'no-placeholders',
          description: 'Process the input. Respond as JSON.',
          input: z.object({ name: z.string() }),
          output: z.object({ result: z.string() }),
        }),
      );

      await service.generate({
        prompt: 'no-placeholders',
        input: { name: 'Alice' },
      });

      const sent = getRequestPrompt(provider);
      expect(sent).toContain('Process the input.');
      expect(sent).toContain('Input: {"name":"Alice"}');
    });

    it('raw-prompt path (no registry def) is unchanged: no Input append, prompt sent as-is', async () => {
      const { service, provider } = setupService();
      await service.generate({ prompt: 'just say hi', input: {} });

      const sent = getRequestPrompt(provider);
      expect(sent).toBe('just say hi');
    });
  });

  describe('generateWithUsage', () => {
    it('returns data and usage for raw prompt', async () => {
      const { service } = setupService();
      const result = await service.generateWithUsage({
        prompt: 'Say hello',
        input: {},
      });

      expect(result.data).toBe('{"result":"hello"}');
      expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 20, totalTokens: 30 });
    });

    it('returns validated data and usage with prompt registry', async () => {
      const { service, promptRegistry } = setupService({ promptRegistry: true });
      promptRegistry?.register(
        definePrompt({
          name: 'greet',
          description: 'Say hello to {{name}}',
          input: z.object({ name: z.string() }),
          output: z.object({ result: z.string() }),
        }),
      );

      const result = await service.generateWithUsage({
        prompt: 'greet',
        input: { name: 'Alice' },
      });

      expect(result.data).toEqual({ result: 'hello' });
      expect(result.usage.inputTokens).toBe(10);
      expect(result.usage.outputTokens).toBe(20);
    });

    it('allows per-request validation overrides', async () => {
      let callCount = 0;
      const provider = createMockProvider({
        complete: vi.fn(async () => {
          callCount += 1;
          if (callCount === 1) {
            return {
              content: '{"wrong":"schema"}',
              model: 'mock-model',
              usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
              finishReason: 'stop',
            };
          }

          return {
            content: '{"result":"hello"}',
            model: 'mock-model',
            usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
            finishReason: 'stop',
          };
        }),
      });

      const promptRegistry = new PromptRegistry();
      promptRegistry.register(
        definePrompt({
          name: 'greet-once',
          description: 'Say hello once',
          input: z.object({}),
          output: z.object({ result: z.string() }),
        }),
      );

      const service = createAIService(
        singleProviderConfig(provider, {
          promptRegistry,
          defaultModel: 'mock-model',
        }),
      );

      await expect(
        service.generateWithUsage({
          prompt: 'greet-once',
          input: {},
          validation: { maxRetries: 0, feedbackOnError: false },
        }),
      ).rejects.toThrow('AI output validation failed after 1 attempts');

      expect(provider.complete).toHaveBeenCalledTimes(1);
    });
  });

  describe('extract', () => {
    it('extracts structured data from text', async () => {
      const provider = createMockProvider({
        complete: vi.fn(async () => ({
          content: '{"name":"Alice","age":30}',
          model: 'mock',
          usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
          finishReason: 'stop',
        })),
      });

      const service = createAIService(singleProviderConfig(provider));
      const schema = z.object({ name: z.string(), age: z.number() });
      const result = await service.extract({ schema, text: 'Alice is 30 years old' });

      expect(result).toEqual({ name: 'Alice', age: 30 });
    });
  });

  describe('classify', () => {
    it('classifies text into labels', async () => {
      const provider = createMockProvider({
        complete: vi.fn(async () => ({
          content: '["urgent","billing"]',
          model: 'mock',
          usage: { inputTokens: 15, outputTokens: 5, totalTokens: 20 },
          finishReason: 'stop',
        })),
      });

      const service = createAIService(singleProviderConfig(provider));
      const result = await service.classify({
        labels: ['urgent', 'billing', 'support'],
        text: 'My payment failed and I need help now!',
      });

      expect(result).toEqual(['urgent', 'billing']);
    });

    it('filters out invalid labels', async () => {
      const provider = createMockProvider({
        complete: vi.fn(async () => ({
          content: '["urgent","invalid_label"]',
          model: 'mock',
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          finishReason: 'stop',
        })),
      });

      const service = createAIService(singleProviderConfig(provider));
      const result = await service.classify({
        labels: ['urgent', 'billing'],
        text: 'test',
      });

      expect(result).toEqual(['urgent']);
    });
  });

  describe('retrieve', () => {
    it('throws when RAG pipeline not configured', async () => {
      const { service } = setupService();
      await expect(service.retrieve({ query: 'test' })).rejects.toThrow(
        'RAG pipeline not configured',
      );
    });

    it('retrieves documents when RAG is configured', async () => {
      const { service } = setupService({ rag: true });

      // The in-memory store is empty so results will be empty, but it should not throw
      const results = await service.retrieve({ query: 'test' });
      expect(Array.isArray(results)).toBe(true);
    });
  });

  describe('budget enforcement', () => {
    it('throws when budget is exceeded', async () => {
      const costTracker = createCostTracker({ dailyCostLimit: 0.001 });
      costTracker.record({
        model: 'gpt-4o',
        provider: 'mock',
        operation: 'generate',
        usage: { inputTokens: 1000, outputTokens: 500, totalTokens: 1500 },
        cost: 0.001,
        latencyMs: 200,
      });

      const provider = createMockProvider();
      const service = createAIService(
        singleProviderConfig(provider, {
          costTracker,
          budget: { tenantId: 't1' },
        }),
      );

      await expect(service.generate({ prompt: 'test', input: {} })).rejects.toThrow(
        'AI budget exceeded',
      );
    });
  });

  describe('multi-provider routing', () => {
    function createNamedProvider(name: string, content = '{"result":"ok"}'): AIProviderAdapter {
      return createMockProvider({
        name,
        complete: vi.fn(async () => ({
          content,
          model: `${name}-model`,
          usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
          finishReason: 'stop',
        })),
      });
    }

    it('routes to the prompt-specified provider', async () => {
      const openai = createNamedProvider('openai', '{"result":"from-openai"}');
      const anthropic = createNamedProvider('anthropic', '{"result":"from-anthropic"}');

      const promptRegistry = new PromptRegistry();
      promptRegistry.register(
        definePrompt({
          name: 'write-bio',
          description: 'Write a bio for {{name}}',
          input: z.object({ name: z.string() }),
          output: z.object({ result: z.string() }),
          model: { name: 'claude-sonnet', provider: 'anthropic' },
        }),
      );

      const service = createAIService({
        providers: { openai, anthropic },
        defaultProvider: 'openai',
        promptRegistry,
      });

      await service.generate({ prompt: 'write-bio', input: { name: 'Alice' } });

      expect(anthropic.complete).toHaveBeenCalled();
      expect(openai.complete).not.toHaveBeenCalled();
    });

    it('falls back to default provider when prompt has no provider', async () => {
      const openai = createNamedProvider('openai');
      const anthropic = createNamedProvider('anthropic');

      const service = createAIService({
        providers: { openai, anthropic },
        defaultProvider: 'openai',
      });

      await service.generate({ prompt: 'raw prompt', input: {} });

      expect(openai.complete).toHaveBeenCalled();
      expect(anthropic.complete).not.toHaveBeenCalled();
    });

    it('lets one tool call override provider, model, and provider-neutral reasoning', async () => {
      const openai = createNamedProvider('openai');
      const anthropic = createNamedProvider('anthropic');
      const service = createAIService({
        providers: { openai, anthropic },
        defaultProvider: 'openai',
      });

      const result = await service.generateWithUsage({
        prompt: 'raw tool prompt',
        input: {},
        tools: [],
        provider: 'anthropic',
        model: 'claude-sonnet-5',
        reasoning: { mode: 'effort', effort: 'medium' },
      });

      expect(result.provider).toBe('anthropic');
      expect(openai.complete).not.toHaveBeenCalled();
      const call = (anthropic.complete as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
      expect(call).toEqual(
        expect.objectContaining({
          model: 'claude-sonnet-5',
          reasoning: { mode: 'effort', effort: 'medium' },
          reasoningEffort: undefined,
        }),
      );
    });

    it('forwards per-call cache and falls back to the service default', async () => {
      const anthropic = createNamedProvider('anthropic');
      const withDefault = createAIService({
        providers: { anthropic },
        defaultProvider: 'anthropic',
        cache: true,
      });

      await withDefault.generate({ prompt: 'raw', input: {} });
      expect((anthropic.complete as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({ cache: true }),
      );

      (anthropic.complete as ReturnType<typeof vi.fn>).mockClear();
      await withDefault.generate({ prompt: 'raw', input: {}, cache: { messages: true } });
      expect((anthropic.complete as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({ cache: { messages: true } }),
      );

      (anthropic.complete as ReturnType<typeof vi.fn>).mockClear();
      await withDefault.generate({ prompt: 'raw', input: {}, cache: false });
      expect((anthropic.complete as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({ cache: false }),
      );
    });

    it('surfaces provider continuation state only on the tool-call result', async () => {
      const providerState = {
        provider: 'anthropic',
        content: [{ type: 'thinking', thinking: 'opaque', signature: 'sig' }],
      };
      const anthropic = createMockProvider({
        name: 'anthropic',
        complete: vi.fn(async () => ({
          content: '',
          model: 'claude-sonnet-5',
          usage: { inputTokens: 4, outputTokens: 3, totalTokens: 7 },
          finishReason: 'tool_use',
          toolCalls: [
            { id: 'tool-1', name: 'lookup', argumentsStatus: 'parsed' as const, arguments: {} },
          ],
          providerState,
        })),
      });
      const service = createAIService({
        providers: { anthropic },
        defaultProvider: 'anthropic',
      });

      const result = await service.generateWithUsage({
        prompt: 'Use a tool',
        input: {},
        tools: [{ name: 'lookup', description: 'Lookup', parameters: { type: 'object' } }],
      });

      expect(result.finishReason).toBe('tool_calls');
      if (result.finishReason === 'tool_calls') {
        expect(result.providerState).toEqual(providerState);
      }
    });

    it('throws when prompt specifies an unknown provider', async () => {
      const openai = createNamedProvider('openai');

      const promptRegistry = new PromptRegistry();
      promptRegistry.register(
        definePrompt({
          name: 'failing',
          description: 'This will fail',
          input: z.object({}),
          output: z.object({ result: z.string() }),
          model: { name: 'some-model', provider: 'nonexistent' },
        }),
      );

      const service = createAIService({
        providers: { openai },
        defaultProvider: 'openai',
        promptRegistry,
      });

      await expect(service.generate({ prompt: 'failing', input: {} })).rejects.toThrow(
        'AI provider "nonexistent" not configured',
      );
    });

    it('records provider name in cost tracker entries', async () => {
      const anthropic = createNamedProvider('anthropic');
      const costTracker = createCostTracker();

      const promptRegistry = new PromptRegistry();
      promptRegistry.register(
        definePrompt({
          name: 'tracked',
          description: 'Tracked prompt',
          input: z.object({}),
          output: z.object({ result: z.string() }),
          model: { name: 'claude-sonnet', provider: 'anthropic' },
        }),
      );

      const service = createAIService({
        providers: { anthropic },
        defaultProvider: 'anthropic',
        promptRegistry,
        costTracker,
      });

      await service.generate({ prompt: 'tracked', input: {} });

      const records = costTracker.getRecords();
      expect(records).toHaveLength(1);
      expect(records[0]?.provider).toBe('anthropic');
    });

    it('extract and classify use default provider', async () => {
      const openai = createNamedProvider('openai', '{"name":"Alice","age":30}');
      const anthropic = createNamedProvider('anthropic');

      const service = createAIService({
        providers: { openai, anthropic },
        defaultProvider: 'openai',
      });

      const schema = z.object({ name: z.string(), age: z.number() });
      await service.extract({ schema, text: 'Alice is 30' });

      expect(openai.complete).toHaveBeenCalled();
      expect(anthropic.complete).not.toHaveBeenCalled();
    });
  });

  describe('prompt override resolution', () => {
    function createNamedProvider(name: string, content = '{"result":"ok"}'): AIProviderAdapter {
      return createMockProvider({
        name,
        complete: vi.fn(async () => ({
          content,
          model: `${name}-model`,
          usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
          finishReason: 'stop',
        })),
      });
    }

    it('uses promptOverrides to route to a different provider', async () => {
      const openai = createNamedProvider('openai');
      const anthropic = createNamedProvider('anthropic', '{"result":"from-anthropic"}');

      const promptRegistry = new PromptRegistry();
      promptRegistry.register(
        definePrompt({
          name: 'write-bio',
          description: 'Write a bio for {{name}}',
          input: z.object({ name: z.string() }),
          output: z.object({ result: z.string() }),
          model: { name: 'gpt-4o', provider: 'openai' },
        }),
      );

      const service = createAIService({
        providers: { openai, anthropic },
        defaultProvider: 'openai',
        promptRegistry,
        promptOverrides: {
          'write-bio': { provider: 'anthropic', model: 'claude-sonnet' },
        },
      });

      await service.generate({ prompt: 'write-bio', input: { name: 'Alice' } });

      expect(anthropic.complete).toHaveBeenCalled();
      expect(openai.complete).not.toHaveBeenCalled();
    });

    it('uses promptOverrides model over prompt-defined model', async () => {
      const openai = createNamedProvider('openai');

      const promptRegistry = new PromptRegistry();
      promptRegistry.register(
        definePrompt({
          name: 'write-bio',
          description: 'Write a bio for {{name}}',
          input: z.object({ name: z.string() }),
          output: z.object({ result: z.string() }),
          model: { name: 'gpt-4o', provider: 'openai' },
        }),
      );

      const service = createAIService({
        providers: { openai },
        defaultProvider: 'openai',
        promptRegistry,
        promptOverrides: {
          'write-bio': { model: 'gpt-4o-mini' },
        },
      });

      await service.generate({ prompt: 'write-bio', input: { name: 'Alice' } });

      const call = (openai.complete as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
      expect(call?.model).toBe('gpt-4o-mini');
    });

    it('passes reasoningEffort from promptOverrides through to the provider request', async () => {
      const openai = createNamedProvider('openai');

      const promptRegistry = new PromptRegistry();
      promptRegistry.register(
        definePrompt({
          name: 'write-bio',
          description: 'Write a bio for {{name}}',
          input: z.object({ name: z.string() }),
          output: z.object({ result: z.string() }),
          model: { name: 'gpt-5.5', provider: 'openai' },
        }),
      );

      const service = createAIService({
        providers: { openai },
        defaultProvider: 'openai',
        promptRegistry,
        promptOverrides: {
          'write-bio': { reasoningEffort: 'medium' },
        },
      });

      await service.generate({ prompt: 'write-bio', input: { name: 'Alice' } });

      const call = (openai.complete as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
      expect(call?.reasoningEffort).toBe('medium');
    });

    it('prefers override reasoningEffort over the prompt-defined value, absent means unset', async () => {
      const openai = createNamedProvider('openai');

      const promptRegistry = new PromptRegistry();
      promptRegistry.register(
        definePrompt({
          name: 'write-bio',
          description: 'Write a bio for {{name}}',
          input: z.object({ name: z.string() }),
          output: z.object({ result: z.string() }),
          model: { name: 'gpt-5.5', provider: 'openai', reasoningEffort: 'low' },
        }),
      );

      const service = createAIService({
        providers: { openai },
        defaultProvider: 'openai',
        promptRegistry,
        promptOverrides: {
          'write-bio': { reasoningEffort: 'high' },
        },
      });

      await service.generate({ prompt: 'write-bio', input: { name: 'Alice' } });
      const call = (openai.complete as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
      expect(call?.reasoningEffort).toBe('high');

      const plain = createNamedProvider('openai');
      const plainRegistry = new PromptRegistry();
      plainRegistry.register(
        definePrompt({
          name: 'write-bio',
          description: 'Write a bio for {{name}}',
          input: z.object({ name: z.string() }),
          output: z.object({ result: z.string() }),
          model: { name: 'gpt-4o', provider: 'openai' },
        }),
      );
      const plainService = createAIService({
        providers: { openai: plain },
        defaultProvider: 'openai',
        promptRegistry: plainRegistry,
      });
      await plainService.generate({ prompt: 'write-bio', input: { name: 'Alice' } });
      const plainCall = (plain.complete as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
      expect(plainCall?.reasoningEffort).toBeUndefined();
    });

    it('allows one generateWithUsage call to omit configured reasoning effort', async () => {
      const openai = createNamedProvider('openai');
      const promptRegistry = new PromptRegistry();
      promptRegistry.register(
        definePrompt({
          name: 'tool-agent',
          description: 'Answer or use a tool',
          input: z.object({}),
          output: z.object({ content: z.string() }),
          model: { name: 'configured-model', provider: 'openai', reasoningEffort: 'high' },
        }),
      );
      const service = createAIService({
        providers: { openai },
        defaultProvider: 'openai',
        promptRegistry,
      });

      await service.generateWithUsage({
        prompt: 'tool-agent',
        input: {},
        tools: [],
        reasoningEffort: null,
      });

      const call = (openai.complete as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
      expect(call?.reasoningEffort).toBeUndefined();
    });

    it('reasoning null clears inherited new and legacy reasoning for generate', async () => {
      const openai = createNamedProvider('openai', '{"content":"ok"}');
      const promptRegistry = new PromptRegistry();
      promptRegistry.register(
        definePrompt({
          name: 'tool-agent',
          description: 'Answer or use a tool',
          input: z.object({}),
          output: z.object({ content: z.string() }),
          model: {
            name: 'configured-model',
            provider: 'openai',
            reasoning: { mode: 'effort', effort: 'medium' },
            reasoningEffort: 'high',
          },
        }),
      );
      const service = createAIService({
        providers: { openai },
        defaultProvider: 'openai',
        promptRegistry,
      });

      await service.generate({
        prompt: 'tool-agent',
        input: {},
        reasoning: null,
      });

      const call = (openai.complete as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
      expect(call?.reasoning).toBeUndefined();
      expect(call?.reasoningEffort).toBeUndefined();
    });

    it('allows one tool-enabled call to override both model and new reasoning config', async () => {
      const openai = createNamedProvider('openai');
      const promptRegistry = new PromptRegistry();
      promptRegistry.register(
        definePrompt({
          name: 'tool-agent',
          description: 'Answer or use a tool',
          input: z.object({}),
          output: z.object({ content: z.string() }),
          model: { name: 'prompt-model', provider: 'openai', reasoningEffort: 'high' },
        }),
      );
      const service = createAIService({
        providers: { openai },
        defaultProvider: 'openai',
        promptRegistry,
      });

      await service.generateWithUsage({
        prompt: 'tool-agent',
        input: {},
        tools: [],
        model: 'tool-model',
        reasoning: { mode: 'disabled' },
      });

      const call = (openai.complete as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
      expect(call?.model).toBe('tool-model');
      expect(call?.reasoning).toEqual({ mode: 'disabled' });
      expect(call?.reasoningEffort).toBe('high');
    });

    it('falls back to defaultModel when neither override nor prompt defines model', async () => {
      const openai = createNamedProvider('openai');

      const promptRegistry = new PromptRegistry();
      promptRegistry.register(
        definePrompt({
          name: 'simple',
          description: 'A simple prompt',
          input: z.object({}),
          output: z.object({ result: z.string() }),
        }),
      );

      const service = createAIService({
        providers: { openai },
        defaultProvider: 'openai',
        promptRegistry,
        defaultModel: 'gpt-4o-mini',
      });

      await service.generate({ prompt: 'simple', input: {} });

      const call = (openai.complete as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
      expect(call?.model).toBe('gpt-4o-mini');
    });

    it('uses prompt model when no override is specified', async () => {
      const openai = createNamedProvider('openai');

      const promptRegistry = new PromptRegistry();
      promptRegistry.register(
        definePrompt({
          name: 'write-bio',
          description: 'Write a bio for {{name}}',
          input: z.object({ name: z.string() }),
          output: z.object({ result: z.string() }),
          model: { name: 'gpt-4o', provider: 'openai' },
        }),
      );

      const service = createAIService({
        providers: { openai },
        defaultProvider: 'openai',
        promptRegistry,
        defaultModel: 'fallback-model',
      });

      await service.generate({ prompt: 'write-bio', input: { name: 'Alice' } });

      const call = (openai.complete as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
      expect(call?.model).toBe('gpt-4o');
    });
  });

  // ── Failure-path cost recording + onAICostRecorded hook ──
  describe('failure-path cost recording', () => {
    function makePromptRegistry(): PromptRegistry {
      const reg = new PromptRegistry();
      reg.register(
        definePrompt({
          name: 'greet',
          description: 'Say hello to {{name}}',
          input: z.object({ name: z.string() }),
          output: z.object({ result: z.string() }),
        }),
      );
      return reg;
    }

    it('records status=success on the happy path with onAICostRecorded', async () => {
      const provider = createMockProvider({
        complete: vi.fn(async () => ({
          content: '{"result":"hi"}',
          model: 'mock',
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          finishReason: 'stop',
        })),
      });
      const costTracker = createCostTracker();
      const hookCalls: Array<{ record: AICostRecord; ctx: AICostContext | undefined }> = [];

      const service = createAIService(
        singleProviderConfig(provider, {
          promptRegistry: makePromptRegistry(),
          costTracker,
          defaultModel: 'mock-model',
          onAICostRecorded: (record, ctx) => {
            hookCalls.push({ record, ctx });
          },
        }),
      );

      await service.generate({
        prompt: 'greet',
        input: { name: 'Alice' },
        costContext: { projectId: 'p1', operationName: 'test' },
      });

      expect(costTracker.getRecords()).toHaveLength(1);
      expect(costTracker.getRecords()[0]?.status).toBe('success');
      expect(hookCalls).toHaveLength(1);
      expect(hookCalls[0]?.record.status).toBe('success');
      expect(hookCalls[0]?.ctx).toEqual({ projectId: 'p1', operationName: 'test' });
    });

    it('recordProviderCost records voice/media cost rows and forwards cost context', async () => {
      const provider = createMockProvider();
      const costTracker = createCostTracker();
      const hookCalls: Array<{ record: AICostRecord; ctx: AICostContext | undefined }> = [];

      const service = createAIService(
        singleProviderConfig(provider, {
          costTracker,
          defaultModel: 'mock-model',
          onAICostRecorded: (record, ctx) => {
            hookCalls.push({ record, ctx });
          },
        }),
      );

      await service.recordProviderCost(
        {
          model: 'livekit-cloud',
          provider: 'livekit',
          operation: 'transport',
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          mediaUsage: { connectionMinutes: 2, participantMinutes: 4 },
          cost: 0.08,
          latencyMs: 120_000,
        },
        { projectId: 'voice-project', serviceArea: 'voice', operationName: 'voice.transport' },
      );

      expect(costTracker.getRecords()).toHaveLength(1);
      expect(costTracker.getRecords()[0]).toMatchObject({
        operation: 'transport',
        status: 'success',
        mediaUsage: { connectionMinutes: 2, participantMinutes: 4 },
        cost: 0.08,
      });
      expect(hookCalls).toHaveLength(1);
      expect(hookCalls[0]?.record.operation).toBe('transport');
      expect(hookCalls[0]?.record.mediaUsage).toEqual({
        connectionMinutes: 2,
        participantMinutes: 4,
      });
      expect(hookCalls[0]?.ctx).toEqual({
        projectId: 'voice-project',
        serviceArea: 'voice',
        operationName: 'voice.transport',
      });
    });

    it('records status=failed with AIValidationError.usage when validation exhausts retries', async () => {
      const provider = createMockProvider({
        complete: vi.fn(async () => ({
          content: '{"wrong":"schema"}',
          model: 'mock',
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          finishReason: 'stop',
        })),
      });
      const costTracker = createCostTracker();
      const hookCalls: Array<{ record: AICostRecord; ctx: AICostContext | undefined }> = [];

      const service = createAIService(
        singleProviderConfig(provider, {
          promptRegistry: makePromptRegistry(),
          costTracker,
          defaultModel: 'mock-model',
          onAICostRecorded: (record, ctx) => {
            hookCalls.push({ record, ctx });
          },
        }),
      );

      await expect(
        service.generate({
          prompt: 'greet',
          input: { name: 'Alice' },
          validation: { maxRetries: 1, feedbackOnError: false },
          costContext: { projectId: 'p2' },
        }),
      ).rejects.toThrow(/AI output validation failed/);

      expect(costTracker.getRecords()).toHaveLength(1);
      const record = costTracker.getRecords()[0];
      expect(record?.status).toBe('failed');
      // Two attempts × 20 tokens each = 40 accumulated via AIValidationError.usage
      expect(record?.usage.totalTokens).toBe(40);
      expect(record?.errorMessage).toMatch(/validation/i);
      expect(hookCalls).toHaveLength(1);
      expect(hookCalls[0]?.record.status).toBe('failed');
      expect(hookCalls[0]?.ctx).toEqual({ projectId: 'p2' });
    });

    it.each([
      'generate',
      'extract',
      'classify',
    ] as const)('records the per-attempt cost when %s exhausts validation retries', async (operation) => {
      const provider = createMockProvider({
        complete: vi.fn(async () => ({
          content: '{"wrong":"schema"}',
          model: 'claude-haiku-5-5',
          usage: { inputTokens: 60_000, outputTokens: 1_000, totalTokens: 61_000 },
          finishReason: 'stop',
        })),
      });
      const costTracker = createCostTracker();
      const service = createAIService(
        singleProviderConfig(provider, {
          promptRegistry: makePromptRegistry(),
          costTracker,
          defaultModel: 'claude-haiku-5-5',
          validation: { maxRetries: 1, feedbackOnError: false },
        }),
      );

      const call =
        operation === 'generate'
          ? service.generate({ prompt: 'greet', input: { name: 'Alice' } })
          : operation === 'extract'
            ? service.extract({ schema: z.object({ result: z.string() }), text: 'x' })
            : service.classify({ labels: ['a'], text: 'x' });
      await expect(call).rejects.toThrow(/AI output validation failed/);

      const record = costTracker.getRecords()[0];
      expect(record?.usage.inputTokens).toBe(120_000);
      // Two 60K-token requests at Claude Haiku 5.5's up-to-100K rates, not one 120K request.
      expect(record?.cost).toBeCloseTo(0.013, 12);
    });

    it('records the per-attempt cost when the streaming validation fallback fails', async () => {
      const reg = new PromptRegistry();
      reg.register(
        definePrompt({
          name: 'structured',
          description: 'Return json',
          input: z.object({}),
          output: z.object({ ok: z.boolean(), name: z.string() }),
        }),
      );
      const usage = { inputTokens: 60_000, outputTokens: 1_000, totalTokens: 61_000 };
      const provider = createMockProvider({
        async *stream() {
          yield { type: 'content_delta' as const, delta: '{"ok":' };
          yield { type: 'usage' as const, usage };
          yield { type: 'done' as const, finishReason: 'stop' };
        },
        complete: vi.fn(async () => ({
          content: '{"still":"wrong"}',
          model: 'claude-haiku-5-5',
          usage,
          finishReason: 'stop',
        })),
      });
      const costTracker = createCostTracker();
      const service = createAIService(
        singleProviderConfig(provider, {
          promptRegistry: reg,
          costTracker,
          defaultModel: 'claude-haiku-5-5',
          validation: { maxRetries: 1, feedbackOnError: false },
        }),
      );

      await expect(async () => {
        for await (const _ of service.streamGenerate({ prompt: 'structured', input: {} })) {
          // drain
        }
      }).rejects.toThrow(/AI output validation failed/);

      const record = costTracker.getRecords()[0];
      expect(record?.usage.inputTokens).toBe(180_000);
      // The streamed request and two fallback attempts, each under the 100K tier.
      expect(record?.cost).toBeCloseTo(0.0195, 12);
    });

    it('records status=failed with zero usage when provider throws an opaque error', async () => {
      const provider = createMockProvider({
        complete: vi.fn(async () => {
          throw new Error('Headers Timeout Error');
        }),
      });
      const costTracker = createCostTracker();

      const service = createAIService(
        singleProviderConfig(provider, {
          costTracker,
          defaultModel: 'mock-model',
        }),
      );

      await expect(service.generate({ prompt: 'just a raw prompt', input: {} })).rejects.toThrow(
        'Headers Timeout Error',
      );

      const records = costTracker.getRecords();
      expect(records).toHaveLength(1);
      expect(records[0]?.status).toBe('failed');
      expect(records[0]?.usage.totalTokens).toBe(0);
      expect(records[0]?.errorMessage).toContain('Headers Timeout Error');
    });

    it('streamGenerate treats bare z.string() outputs as text mode: responseFormat text, no schema, raw-string data, no fallback', async () => {
      const captured: Record<string, unknown>[] = [];
      const provider: AIProviderAdapter = {
        name: 'mock',
        complete: vi.fn(async () => {
          throw new Error('validation fallback must not fire for text mode');
        }),
        async *stream(request) {
          captured.push({
            responseFormat: request.responseFormat,
            responseSchema: request.responseSchema,
            prompt: request.prompt,
          });
          yield { type: 'content_delta' as const, delta: 'טקסט ' };
          yield { type: 'content_delta' as const, delta: 'מנוקד' };
          yield {
            type: 'usage' as const,
            usage: { inputTokens: 5, outputTokens: 7, totalTokens: 12 },
          };
          yield { type: 'done' as const, finishReason: 'stop' };
        },
        embed: vi.fn(),
      };

      const promptRegistry = new PromptRegistry();
      promptRegistry.register(
        definePrompt({
          name: 'bare_text',
          domain: 'test',
          system: 'SYSTEM',
          description: '{{text}}',
          input: z.object({ text: z.string() }),
          output: z.string(),
          disableTextModeBrevityHint: true,
        }),
      );

      const service = createAIService(
        singleProviderConfig(provider, {
          promptRegistry,
          defaultModel: 'mock-model',
          enableStrictStructuredOutputs: true,
        }),
      );

      const events: Record<string, unknown>[] = [];
      for await (const event of service.streamGenerate({
        prompt: 'bare_text',
        input: { text: 'שלום' },
      })) {
        events.push(event as unknown as Record<string, unknown>);
      }

      // Request went out in text mode with no schema attached.
      expect(captured).toHaveLength(1);
      expect(captured[0]?.responseFormat).toBe('text');
      expect(captured[0]?.responseSchema).toBeUndefined();
      // disableTextModeBrevityHint honored — no English tail appended.
      expect(captured[0]?.prompt).not.toMatch(/ONLY the plain text/);

      const done = events.find((e) => e.type === 'done');
      expect(done?.data).toBe('טקסט מנוקד');
      expect(done?.usage).toEqual({ inputTokens: 5, outputTokens: 7, totalTokens: 12 });
      // No JSON-validation fallback (provider.complete would have thrown).
      expect(done?.validationFallbackFired).toBeFalsy();
    });

    it('streamGenerate records status=failed on mid-stream transport error', async () => {
      const provider: AIProviderAdapter = {
        name: 'mock',
        complete: vi.fn(),
        async *stream() {
          yield { type: 'content_delta' as const, delta: '' };
          throw new Error('socket hang up');
        },
        embed: vi.fn(),
      };
      const costTracker = createCostTracker();

      const service = createAIService(
        singleProviderConfig(provider, {
          costTracker,
          defaultModel: 'mock-model',
        }),
      );

      const iterator = service.streamGenerate({ prompt: 'test', input: {} });
      await expect(async () => {
        for await (const _ of iterator) {
          // drain
        }
      }).rejects.toThrow('socket hang up');

      const records = costTracker.getRecords();
      expect(records).toHaveLength(1);
      expect(records[0]?.status).toBe('failed');
      expect(records[0]?.errorMessage).toContain('socket hang up');
    });

    it('streamGenerate records status=failed with combined stream+fallback usage on fallback validation failure', async () => {
      const reg = new PromptRegistry();
      reg.register(
        definePrompt({
          name: 'structured',
          description: 'Return json',
          input: z.object({}),
          output: z.object({ ok: z.boolean(), name: z.string() }),
        }),
      );
      const stream = vi.fn().mockImplementation(async function* () {
        // Emit malformed JSON so local parse fails and we fall back
        yield { type: 'content_delta' as const, delta: '{"ok":' };
        yield {
          type: 'usage' as const,
          usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 },
        };
        yield { type: 'done' as const, finishReason: 'stop' };
      });
      const complete = vi.fn(async () => ({
        content: '{"still":"wrong"}',
        model: 'mock',
        usage: { inputTokens: 50, outputTokens: 5, totalTokens: 55 },
        finishReason: 'stop',
      }));
      const provider: AIProviderAdapter = {
        name: 'mock',
        complete,
        stream,
        embed: vi.fn(),
      };
      const costTracker = createCostTracker();

      const service = createAIService(
        singleProviderConfig(provider, {
          promptRegistry: reg,
          costTracker,
          defaultModel: 'mock-model',
          validation: { maxRetries: 0, feedbackOnError: false },
        }),
      );

      const iterator = service.streamGenerate({ prompt: 'structured', input: {} });
      await expect(async () => {
        for await (const _ of iterator) {
          // drain
        }
      }).rejects.toThrow(/AI output validation failed/);

      const records = costTracker.getRecords();
      expect(records).toHaveLength(1);
      expect(records[0]?.status).toBe('failed');
      // streamUsage (105) + fallback validation usage (55) = 160 total
      expect(records[0]?.usage.totalTokens).toBe(160);
      expect(records[0]?.usage.inputTokens).toBe(150);
      expect(records[0]?.usage.outputTokens).toBe(10);
    });

    it('onAICostRecorded hook errors are swallowed and do not break the AI call', async () => {
      const provider = createMockProvider({
        complete: vi.fn(async () => ({
          content: '{"result":"ok"}',
          model: 'mock',
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
          finishReason: 'stop',
        })),
      });
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const service = createAIService(
        singleProviderConfig(provider, {
          promptRegistry: makePromptRegistry(),
          defaultModel: 'mock-model',
          onAICostRecorded: () => {
            throw new Error('hook boom');
          },
        }),
      );

      const result = await service.generate({ prompt: 'greet', input: { name: 'Alice' } });
      expect(result).toEqual({ result: 'ok' });
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('hook boom'));
      consoleSpy.mockRestore();
    });
  });

  // ── Text-mode brevity-hint suffix (and its opt-out) ──
  // The ai-service auto-detects single-string-field output schemas
  // (e.g. z.object({ content: z.string() })) and switches to plain text
  // mode while appending a brevity-hint suffix that tells the model to
  // "Respond with ONLY the plain text content...". That hint is the right
  // default for short Q&A but collapses long-form prose into bullet points
  // on some models — so prompts can opt out via
  // `disableTextModeBrevityHint: true`.
  describe('text-mode brevity hint', () => {
    function makeStreamSpy() {
      return vi.fn().mockImplementation(async function* () {
        yield { type: 'content_delta' as const, delta: 'short body' };
        yield {
          type: 'usage' as const,
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        };
        yield { type: 'done' as const, finishReason: 'stop' };
      });
    }

    function getStreamRequest(streamSpy: ReturnType<typeof vi.fn>): {
      system?: string;
      prompt?: string;
      responseFormat?: string;
      reasoning?: unknown;
      reasoningEffort?: string;
    } {
      const firstCall = streamSpy.mock.calls[0] as unknown[] | undefined;
      const req = firstCall?.[0] as
        | { system?: string; prompt?: string; responseFormat?: string }
        | undefined;
      return req ?? {};
    }

    async function drain<T>(iter: AsyncIterable<T>): Promise<void> {
      for await (const _ of iter) {
        // drain
      }
    }

    it('default text-mode (single string field, no opt-out): appends brevity-hint suffix', async () => {
      const streamSpy = makeStreamSpy();
      const provider: AIProviderAdapter = {
        name: 'mock',
        complete: vi.fn(),
        stream: streamSpy,
        embed: vi.fn(),
      };
      const reg = new PromptRegistry();
      reg.register(
        definePrompt({
          name: 'qa',
          description: 'Answer the question.',
          input: z.object({}),
          output: z.object({ content: z.string() }),
        }),
      );
      const service = createAIService(
        singleProviderConfig(provider, { promptRegistry: reg, defaultModel: 'mock-model' }),
      );

      await drain(service.streamGenerate({ prompt: 'qa', input: {} }));

      const req = getStreamRequest(streamSpy);
      expect(req.prompt ?? '').toContain('Respond with ONLY the plain text content');
      expect(req.responseFormat).toBe('text');
    });

    it('forwards registered system prompts on streaming calls', async () => {
      const streamSpy = makeStreamSpy();
      const provider: AIProviderAdapter = {
        name: 'mock',
        complete: vi.fn(),
        stream: streamSpy,
        embed: vi.fn(),
      };
      const reg = new PromptRegistry();
      reg.register(
        definePrompt({
          name: 'stream-system',
          system: 'You are {{role}}.',
          description: 'Write about {{topic}}',
          input: z.object({
            role: z.string(),
            topic: z.string(),
            locale: z.string(),
          }),
          output: z.object({ content: z.string() }),
          disableTextModeBrevityHint: true,
        }),
      );
      const service = createAIService(
        singleProviderConfig(provider, { promptRegistry: reg, defaultModel: 'mock-model' }),
      );

      await drain(
        service.streamGenerate({
          prompt: 'stream-system',
          input: { role: 'editor', topic: 'Baghdad', locale: 'he' },
        }),
      );

      const req = getStreamRequest(streamSpy);
      expect(req.system).toBe('You are editor.');
      expect(req.prompt).toBe('Write about Baghdad\n\nInput: {"locale":"he"}');
      expect(req.responseFormat).toBe('text');
    });

    it('reasoning null clears inherited new and legacy reasoning for streaming', async () => {
      const streamSpy = makeStreamSpy();
      const provider: AIProviderAdapter = {
        name: 'openai',
        complete: vi.fn(),
        stream: streamSpy,
        embed: vi.fn(),
      };
      const reg = new PromptRegistry();
      reg.register(
        definePrompt({
          name: 'stream-reasoning',
          description: 'Answer the question.',
          input: z.object({}),
          output: z.object({ content: z.string() }),
          model: {
            provider: 'openai',
            reasoning: { mode: 'effort', effort: 'medium' },
            reasoningEffort: 'high',
          },
        }),
      );
      const service = createAIService(
        singleProviderConfig(provider, { promptRegistry: reg, defaultModel: 'mock-model' }),
      );

      await drain(
        service.streamGenerate({
          prompt: 'stream-reasoning',
          input: {},
          reasoning: null,
        }),
      );

      const request = getStreamRequest(streamSpy);
      expect(request?.reasoning).toBeUndefined();
      expect(request?.reasoningEffort).toBeUndefined();
    });

    it('text-mode with disableTextModeBrevityHint=true: omits brevity-hint suffix but stays in text mode', async () => {
      const streamSpy = makeStreamSpy();
      const provider: AIProviderAdapter = {
        name: 'mock',
        complete: vi.fn(),
        stream: streamSpy,
        embed: vi.fn(),
      };
      const reg = new PromptRegistry();
      reg.register(
        definePrompt({
          name: 'long-form',
          description: 'Write a long chapter. Output the title on the first line as a markdown H1.',
          input: z.object({}),
          output: z.object({ content: z.string() }),
          disableTextModeBrevityHint: true,
        }),
      );
      const service = createAIService(
        singleProviderConfig(provider, { promptRegistry: reg, defaultModel: 'mock-model' }),
      );

      await drain(service.streamGenerate({ prompt: 'long-form', input: {} }));

      const req = getStreamRequest(streamSpy);
      const sent = req.prompt ?? '';
      expect(sent).not.toContain('Respond with ONLY the plain text content');
      expect(sent).not.toContain('Do NOT wrap your response in JSON');
      // Body must still be there — only the appended suffix is suppressed
      expect(sent).toContain('Write a long chapter');
      // And we are still in text mode (the whole point of the opt-out is to
      // keep the streamed payload as raw text so JSON-escape rules never
      // apply — e.g. for Hebrew content with embedded gershayim).
      expect(req.responseFormat).toBe('text');
    });

    it('json-mode (multi-field schema) is unaffected by the opt-out flag: JSON instruction still appended', async () => {
      const streamSpy = vi.fn().mockImplementation(async function* () {
        yield { type: 'content_delta' as const, delta: '{"a":"x","b":"y"}' };
        yield {
          type: 'usage' as const,
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        };
        yield { type: 'done' as const, finishReason: 'stop' };
      });
      const provider: AIProviderAdapter = {
        name: 'mock',
        complete: vi.fn(),
        stream: streamSpy,
        embed: vi.fn(),
      };
      const reg = new PromptRegistry();
      reg.register(
        definePrompt({
          name: 'multi',
          description: 'Return two fields.',
          input: z.object({}),
          output: z.object({ a: z.string(), b: z.string() }),
          // Even with the flag set, multi-field schemas are not text-mode
          // candidates, so this flag is a no-op for them.
          disableTextModeBrevityHint: true,
        }),
      );
      const service = createAIService(
        singleProviderConfig(provider, { promptRegistry: reg, defaultModel: 'mock-model' }),
      );

      await drain(service.streamGenerate({ prompt: 'multi', input: {} }));

      const req = getStreamRequest(streamSpy);
      expect(req.responseFormat).toBe('json');
      expect(req.prompt ?? '').toContain('Respond with a valid JSON object');
      // And the text-mode hint is definitely NOT in a JSON-mode call.
      expect(req.prompt ?? '').not.toContain('Respond with ONLY the plain text content');
    });

    it('preserves explicit event.cost = 0 and valid positive event.cost, while neutralizing negative/NaN cost', async () => {
      const runWithCost = async (cost: unknown) => {
        const provider: AIProviderAdapter = {
          name: 'mock',
          complete: vi.fn(),
          async *stream() {
            yield { type: 'content_delta' as const, delta: '{"ok":true}' };
            yield {
              type: 'done' as const,
              finishReason: 'stop',
              usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
              cost: cost as number,
            };
          },
          embed: vi.fn(),
        };
        const costTracker = createCostTracker();
        const service = createAIService(
          singleProviderConfig(provider, {
            costTracker,
            defaultModel: 'unknown-custom-model',
          }),
        );
        const events = [];
        for await (const event of service.streamGenerate({ prompt: 'test', input: {} })) {
          events.push(event);
        }
        const done = events.find((e) => e.type === 'done');
        return { done, record: costTracker.getRecords()[0] };
      };

      const zero = await runWithCost(0);
      expect(zero.done).toMatchObject({ type: 'done', cost: 0, costAvailable: true });
      expect(zero.record?.cost).toBe(0);

      const positive = await runWithCost(0.0125);
      expect(positive.done).toMatchObject({ type: 'done', cost: 0.0125, costAvailable: true });
      expect(positive.record?.cost).toBe(0.0125);

      const negative = await runWithCost(-1);
      expect(negative.done).toMatchObject({
        type: 'done',
        cost: undefined,
        costAvailable: false,
      });
      expect(negative.record?.cost).toBeNull();

      const nan = await runWithCost(Number.NaN);
      expect(nan.done).toMatchObject({
        type: 'done',
        cost: undefined,
        costAvailable: false,
      });
      expect(nan.record?.cost).toBeNull();
    });

    it('records failed cost entry and propagates error when stream aborts mid-flight', async () => {
      const controller = new AbortController();
      const provider: AIProviderAdapter = {
        name: 'mock',
        complete: vi.fn(),
        async *stream(req) {
          yield { type: 'content_delta' as const, delta: 'part1 ' };
          controller.abort(new Error('stream aborted by caller'));
          if (req.signal?.aborted) {
            throw req.signal.reason;
          }
        },
        embed: vi.fn(),
      };
      const costTracker = createCostTracker();
      const service = createAIService(
        singleProviderConfig(provider, { costTracker, defaultModel: 'gpt-4o' }),
      );

      const collected: string[] = [];
      await expect(
        (async () => {
          for await (const event of service.streamGenerate({
            prompt: 'test',
            input: {},
            signal: controller.signal,
          })) {
            if (event.type === 'delta' && event.text !== undefined) collected.push(event.text);
          }
        })(),
      ).rejects.toThrow('stream aborted by caller');

      expect(collected).toEqual(['part1 ']);
      expect(costTracker.getRecords()).toHaveLength(1);
      expect(costTracker.getRecords()[0]).toMatchObject({
        status: 'failed',
        errorMessage: 'stream aborted by caller',
      });
    });

    it('classify() with strictStructuredOutputs passes a separate array schema to each call', async () => {
      const complete = vi.fn(async (_request: ProviderRequest) => ({
        content: '["billing","unknown"]',
        model: 'mock-model',
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        cost: 0.001,
        finishReason: 'stop' as const,
      }));
      const provider = createMockProvider({ complete });
      const service = createAIService(
        singleProviderConfig(provider, {
          defaultModel: 'mock-model',
          enableStrictStructuredOutputs: true,
        }),
      );

      const r1 = await service.classify({ text: 'invoice', labels: ['billing', 'support'] });
      const r2 = await service.classify({ text: 'charge', labels: ['billing', 'support'] });
      expect(r1).toEqual(['billing']);
      expect(r2).toEqual(['billing']);
      expect(complete).toHaveBeenCalledTimes(2);
      const schema1 = complete.mock.calls[0]?.[0]?.responseSchema;
      const schema2 = complete.mock.calls[1]?.[0]?.responseSchema;
      expect(schema1).toBeDefined();
      expect(schema1).toEqual(schema2);
      // Each request has its own copy: changing it does not reach the next one.
      if (schema1) schema1.type = 'object';
      await service.classify({ text: 'again', labels: ['billing', 'support'] });
      const schema3 = complete.mock.calls[2]?.[0]?.responseSchema;
      expect(schema3?.type).toBe('array');
      expect((schema3?.items as Record<string, unknown> | undefined)?.type).toBe('string');
    });
  });

  // ── Backward-compat: record() input type keeps `status` optional ──
  describe('CostTracker backward-compat', () => {
    it('record(entry) without status still compiles and defaults to success', () => {
      // This test's real value is type-level: if `status` stops being
      // optional on AICostRecordInput, this file fails to compile and
      // every external consumer of CostTracker.record breaks.
      const tracker = createCostTracker();
      const entry: AICostRecordInput = {
        model: 'm',
        provider: 'p',
        operation: 'generate',
        usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
        cost: null,
        latencyMs: 0,
      };
      tracker.record(entry);
      expect(tracker.getRecords()).toHaveLength(1);
      expect(tracker.getRecords()[0]?.status).toBe('success');
    });

    it('a consumer-supplied CostTracker mock without status handling still satisfies the interface', () => {
      // Consumers writing their own tracker mocks (e.g. in framework tests)
      // should not have to know about the new `status` field.
      const seen: AICostRecordInput[] = [];
      const tracker: CostTracker = {
        record(entry) {
          seen.push(entry);
        },
        checkBudget(_config) {
          return { allowed: true };
        },
        getDailyUsage() {
          return { totalTokens: 0, totalCost: 0, costAvailable: false, requestCount: 0 };
        },
        getRecords() {
          return [];
        },
      };
      tracker.record({
        model: 'm',
        provider: 'p',
        operation: 'generate',
        usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
        cost: null,
        latencyMs: 0,
      });
      expect(seen).toHaveLength(1);
    });
  });

  describe('OpenAI strict mode and optional output properties', () => {
    // OpenAI strict mode cannot omit a property: an optional one goes out required-but-nullable
    // and comes back as null. The service drops those nulls before the prompt's Zod schema runs,
    // and keeps null where the schema itself allows it.
    const outputSchema = z.object({
      title: z.string(),
      note: z.string().optional(),
      reviewer: z.string().nullable(),
      steps: z.array(z.object({ label: z.string(), weight: z.number().optional() })),
    });
    const openAIAnswer = {
      title: 'Fractions',
      note: null,
      reviewer: null,
      steps: [{ label: 'warm-up', weight: null }],
    };
    const restored = { title: 'Fractions', reviewer: null, steps: [{ label: 'warm-up' }] };

    function registry(): PromptRegistry {
      const promptRegistry = new PromptRegistry();
      promptRegistry.register(
        definePrompt({
          name: 'lesson',
          description: 'Plan a lesson as JSON.',
          input: z.object({}),
          output: outputSchema,
        }),
      );
      return promptRegistry;
    }

    it('generate() validates an OpenAI strict answer on the first attempt', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify(openAIAnswer) }, finish_reason: 'stop' }],
          model: 'gpt-6-luna',
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      });
      vi.stubGlobal('fetch', mockFetch);
      try {
        const service = createAIService(
          singleProviderConfig(createOpenAIAdapter({ apiKey: 'sk-test', model: 'gpt-6-luna' }), {
            promptRegistry: registry(),
            enableStrictStructuredOutputs: true,
          }),
        );

        await expect(service.generate({ prompt: 'lesson', input: {} })).resolves.toEqual(restored);
        expect(mockFetch).toHaveBeenCalledTimes(1);
        const body = JSON.parse(mockFetch.mock.calls[0]?.[1].body);
        expect(body.response_format.json_schema.schema.required).toEqual([
          'title',
          'note',
          'reviewer',
          'steps',
        ]);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('streamGenerate() restores omitted properties without the non-streaming fallback', async () => {
      const complete = vi.fn();
      const provider = createMockProvider({
        complete,
        async *stream() {
          yield { type: 'content_delta' as const, delta: JSON.stringify(openAIAnswer) };
          yield { type: 'done' as const, finishReason: 'stop' };
        },
      });
      const service = createAIService(
        singleProviderConfig(provider, {
          promptRegistry: registry(),
          enableStrictStructuredOutputs: true,
        }),
      );

      const events: Record<string, unknown>[] = [];
      for await (const event of service.streamGenerate({ prompt: 'lesson', input: {} })) {
        events.push(event as Record<string, unknown>);
      }

      const done = events.find((event) => event.type === 'done');
      expect(done?.data).toEqual(restored);
      expect(done?.validationFallbackFired).toBe(false);
      expect(complete).not.toHaveBeenCalled();
    });

    it('validates a strict final answer returned alongside caller tools', async () => {
      const provider = createMockProvider({
        complete: vi.fn(async () => ({
          content: JSON.stringify(openAIAnswer),
          model: 'gpt-6-luna',
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          finishReason: 'stop',
        })),
      });
      const service = createAIService(
        singleProviderConfig(provider, {
          promptRegistry: registry(),
          enableStrictStructuredOutputs: true,
        }),
      );

      const result = await service.generateWithUsage({
        prompt: 'lesson',
        input: {},
        tools: [{ name: 'lookup', description: 'Look up', parameters: { type: 'object' } }],
        outputValidation: 'prompt',
      });

      expect(result.finishReason).toBe('stop');
      if (result.finishReason !== 'tool_calls') expect(result.data).toEqual(restored);
    });

    it('leaves nulls alone when no provider schema was sent', async () => {
      const provider = createMockProvider({
        complete: vi.fn(async () => ({
          content: JSON.stringify(openAIAnswer),
          model: 'mock-model',
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          finishReason: 'stop',
        })),
      });
      const service = createAIService(
        singleProviderConfig(provider, {
          promptRegistry: registry(),
          validation: { maxRetries: 0 },
        }),
      );

      await expect(service.generate({ prompt: 'lesson', input: {} })).rejects.toThrow(
        'AI output validation failed',
      );
    });
  });

  describe('OpenAI structured-output tool with a url field under GPT-6 reasoning', () => {
    // Two OpenAI 400s used to stop this prompt: Chat Completions refuses function tools under
    // GPT-6 reasoning, and strict mode refuses the `uri` format of `z.string().url()`.
    const outputSchema = z.object({ title: z.string(), link: z.string().url() });

    function registry(): PromptRegistry {
      const promptRegistry = new PromptRegistry();
      promptRegistry.register(
        definePrompt({
          name: 'resource',
          description: 'Name one resource as JSON.',
          input: z.object({}),
          output: outputSchema,
          structuredOutputTransport: 'tool',
        }),
      );
      return promptRegistry;
    }

    function responsesAnswer(args: Record<string, unknown>) {
      return {
        ok: true,
        json: async () => ({
          status: 'completed',
          model: 'gpt-6-luna',
          output: [
            {
              type: 'function_call',
              call_id: 'call_1',
              name: 'return_structured_response',
              arguments: JSON.stringify(args),
            },
          ],
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        }),
      };
    }

    it('sends the tool to Responses without the uri format and still validates the url', async () => {
      const mockFetch = vi
        .fn()
        .mockResolvedValueOnce(responsesAnswer({ title: 'Docs', link: 'not a url' }))
        .mockResolvedValueOnce(responsesAnswer({ title: 'Docs', link: 'https://example.com' }));
      vi.stubGlobal('fetch', mockFetch);
      try {
        const service = createAIService(
          singleProviderConfig(createOpenAIAdapter({ apiKey: 'sk-test', model: 'gpt-6-luna' }), {
            promptRegistry: registry(),
            enableStrictStructuredOutputs: true,
            validation: { maxRetries: 1 },
          }),
        );

        await expect(service.generate({ prompt: 'resource', input: {} })).resolves.toEqual({
          title: 'Docs',
          link: 'https://example.com',
        });
        // The first answer failed the Zod url check and was retried.
        expect(mockFetch).toHaveBeenCalledTimes(2);
        for (const [url, init] of mockFetch.mock.calls) {
          expect(url).toBe('https://api.openai.com/v1/responses');
          const body = JSON.parse(init.body);
          expect(body.tools[0].parameters.properties.link).toEqual({
            type: 'string',
            description: 'Expected string format: uri.',
          });
          expect(body.tool_choice).toEqual({
            type: 'function',
            name: 'return_structured_response',
          });
        }
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });
});
