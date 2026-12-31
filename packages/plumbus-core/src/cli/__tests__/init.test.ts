import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AGENT_WIRING_VERSION,
  generateAgentsMd,
  generateClaudeMd,
  generateCopilotInstructions,
  generateCursorCapabilityRule,
  generateCursorRule,
  generateProjectBrief,
  writeAgentFiles,
} from '../commands/init.js';

function readGeneratedClaudeInstructions(inline: boolean, monorepo = false): string {
  const root = mkdtempSync(path.join(tmpdir(), 'plumbus-claude-import-'));
  try {
    writeAgentFiles(root, ['claude'], inline, false, monorepo);
    const claude = readFileSync(path.join(root, 'CLAUDE.md'), 'utf8');
    expect(claude).toMatch(/^@AGENTS\.md$/m);
    return `${claude}\n${readFileSync(path.join(root, 'AGENTS.md'), 'utf8')}`;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('plumbus init', () => {
  describe('Copilot instructions', () => {
    it('generates reference-mode instructions', () => {
      const content = generateCopilotInstructions(false);
      expect(content).toContain('Plumbus Framework');
      expect(content).toContain(`plumbus:agent-wiring version=${AGENT_WIRING_VERSION}`);
      expect(content).toContain('Non-Negotiable Guardrails');
      expect(content).toContain('git checkout');
      expect(content).toContain(
        'open `node_modules/@plumbus/<package>/instructions/README.md` first',
      );
      const instructions = {
        core: ['guardrails', 'framework', 'capabilities', 'upgrading-0.5-capabilities'],
        ui: ['framework'],
        'knowledge-base': ['conventions', 'README'],
        'chat-ui': ['framework', 'wiring-chat-panel', 'custom-ui', 'action-confirmation', 'README'],
        voice: [
          'framework',
          'client-stt',
          'local-providers',
          'defining-voices',
          'continuous-sessions',
          'providers',
          'cost-tracking',
          'testing',
          'security',
          'noise-cancellation',
          'README',
        ],
        'voice-deepdub': ['README', 'framework'],
        'voice-soniox': ['README', 'framework'],
        'voice-elevenlabs': ['README', 'framework'],
        'voice-minimax': ['README', 'framework'],
        'voice-livekit': [
          'README',
          'framework',
          'client-session',
          'agent-worker',
          'noise-cancellation',
        ],
        'voice-openai': ['README', 'framework'],
        mcp: ['framework', 'expose-a-capability', 'tasks', 'testing', 'README'],
        'ai-bedrock': ['framework', 'pricing', 'README'],
        api: ['framework', 'expose-a-capability', 'manifest-and-cli', 'testing', 'README'],
        'browser-extension': ['browser-extension'],
        auth: [
          'framework',
          'configure-runtime',
          'providers',
          'sessions-and-csrf',
          'resolvers',
          'testing',
          'README',
        ],
        'auth-cognito': [
          'framework',
          'configure-cognito',
          'hosted-login-options',
          'logout',
          'attested-sign-in',
          'testing',
          'README',
        ],
        payments: [
          'framework',
          'wiring',
          'options',
          'capabilities-and-events',
          'testing',
          'README',
        ],
        'payments-stripe': ['framework', 'configure-stripe', 'webhooks', 'testing', 'README'],
      };
      for (const [pkg, files] of Object.entries(instructions)) {
        for (const file of files) {
          expect(content).toContain(`node_modules/@plumbus/${pkg}/instructions/${file}.md`);
        }
      }
      expect(content).toContain('Edit Zones');
      expect(content).toContain('plumbus ui generate');
      expect(content).toContain('Documentation Maintenance');
      expect(content).toContain('app/entities/');
      expect(content).toContain('docs/architecture/data-model.md');
      expect(content).toContain('<!-- /plumbus:agent-wiring -->');
    });

    it('generates inline-mode instructions', () => {
      const content = generateCopilotInstructions(true);
      expect(content).toContain('Plumbus Framework');
      expect(content).toContain(`plumbus:agent-wiring version=${AGENT_WIRING_VERSION}`);
      expect(content).toContain('Non-Negotiable Guardrails');
      expect(content).toContain('<!-- bundled instruction: flows.md -->');
      expect(content).toContain('## Retry Policy');
      expect(content).toContain('<!-- bundled instruction: stabilization.md -->');
      expect(content).toContain('ai-bedrock');
      expect(content).toContain(
        'open `node_modules/@plumbus/<package>/instructions/README.md` first',
      );
      expect(content).toContain('node_modules/@plumbus/core/instructions/deployment.md');
      expect(content).toContain('Documentation Maintenance');
    });
  });

  describe('Cursor rules', () => {
    it('generates main rule with frontmatter', () => {
      const content = generateCursorRule(false);
      expect(content).toContain('---');
      expect(content).toContain('description:');
      expect(content).toContain('globs: app/**');
      expect(content).toContain(`plumbus:agent-wiring version=${AGENT_WIRING_VERSION}`);
      expect(content).toContain('Non-Negotiable Guardrails');
      expect(content).toContain('git reset');
      expect(content).toContain('node_modules/@plumbus/core/instructions/');
      expect(content).toContain('node_modules/@plumbus/ui/instructions/');
      expect(content).toContain('Documentation Maintenance');
      expect(content).toContain('<!-- /plumbus:agent-wiring -->');
    });

    it('generates capability-specific rule', () => {
      const content = generateCursorCapabilityRule();
      expect(content).toContain('globs: app/capabilities/**');
      expect(content).toContain('defineCapability()');
      expect(content).toContain(`plumbus:agent-wiring version=${AGENT_WIRING_VERSION}`);
      expect(content).toContain('ctx.capabilities.invoke');
      expect(content).toContain('exposeAs: ["api"]');
      expect(content).toContain(
        'node_modules/@plumbus/core/instructions/upgrading-0.5-capabilities.md',
      );
      expect(content).toContain('node_modules/@plumbus/api/instructions/README.md');
      expect(content).toContain('custom service, controller, route, or worker');
      expect(content).toContain('git clean');
      expect(content).toContain('<!-- /plumbus:agent-wiring -->');
    });
  });

  describe('AGENTS.md', () => {
    it('generates agent-agnostic reference format', () => {
      const content = generateAgentsMd(false);
      expect(content).toContain('# AGENTS.md — Plumbus Framework');
      expect(content).toContain('format=agents-md');
      expect(content).toContain(`plumbus:agent-wiring version=${AGENT_WIRING_VERSION}`);
      expect(content).toContain('Directory Structure');
      expect(content).toContain('Edit Zones');
      expect(content).toContain('Non-Negotiable Guardrails');
      expect(content).toContain('git restore');
      expect(content).toContain('node_modules/@plumbus/core/instructions/guardrails.md');
      expect(content).toContain('node_modules/@plumbus/core/instructions/');
      expect(content).toContain('node_modules/@plumbus/ui/instructions/');
      expect(content).toContain('Documentation Maintenance');
      expect(content).toContain('app/capabilities/');
      expect(content).toContain('docs/capabilities/index.md');
      expect(content).toContain('<!-- /plumbus:agent-wiring -->');
    });

    it('generates inline format', () => {
      const content = generateAgentsMd(true);
      expect(content).toContain(`plumbus:agent-wiring version=${AGENT_WIRING_VERSION}`);
      expect(content).toContain('Non-Negotiable Guardrails');
      expect(content).toContain('<!-- bundled instruction: flows.md -->');
      expect(content).toContain('## Retry Policy');
      expect(content).toContain('<!-- bundled instruction: stabilization.md -->');
      expect(content).toContain('node_modules/@plumbus/core/instructions/deployment.md');
      expect(content).toContain('Documentation Maintenance');
    });
  });

  describe('CLAUDE.md', () => {
    it('imports AGENTS.md inside a managed block without duplicating guidance', () => {
      const claude = generateClaudeMd(false);
      expect(claude).toContain('format=claude');
      expect(claude).toContain(`plumbus:agent-wiring version=${AGENT_WIRING_VERSION}`);
      expect(claude).toMatch(/^@AGENTS\.md$/m);
      expect(claude).not.toContain('Non-Negotiable Guardrails');
      expect(claude).toContain('<!-- /plumbus:agent-wiring -->');
    });

    it('writes CLAUDE.md via writeAgentFiles', () => {
      const tempDir = mkdtempSync(path.join(tmpdir(), 'plumbus-init-claude-'));
      try {
        const written = writeAgentFiles(tempDir, ['claude'], false, false);
        expect(written.map((result) => result.path)).toContain('CLAUDE.md');
        const content = readFileSync(path.join(tempDir, 'CLAUDE.md'), 'utf-8');
        expect(content).toMatch(/^@AGENTS\.md$/m);
        expect(readFileSync(path.join(tempDir, 'AGENTS.md'), 'utf8')).toContain(
          'Non-Negotiable Guardrails',
        );
        expect(content).toContain('format=claude');
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe('Project brief', () => {
    it('generates a placeholder brief', () => {
      const brief = generateProjectBrief();
      expect(brief).toContain('Project Brief');
      expect(brief).toContain('plumbus agent sync');
      expect(brief).not.toContain('## Configuration');
    });

    it('can skip writing the placeholder brief', () => {
      const tempDir = mkdtempSync(path.join(tmpdir(), 'plumbus-init-'));

      try {
        const written = writeAgentFiles(tempDir, ['copilot'], false, false);
        expect(written.map((result) => result.path)).toContain('.github/copilot-instructions.md');
        expect(written.map((result) => result.path)).not.toContain('.plumbus/briefs/project.md');
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe('writeAgentFiles', () => {
    it('skips existing files in default create mode', () => {
      const tempDir = mkdtempSync(path.join(tmpdir(), 'plumbus-init-'));
      const filePath = path.join(tempDir, '.github', 'copilot-instructions.md');

      try {
        mkdirSync(path.dirname(filePath), { recursive: true });
        writeFileSync(filePath, 'custom instructions', 'utf-8');

        const results = writeAgentFiles(tempDir, ['copilot'], false, false);
        expect(results[0]?.action).toBe('skipped');
        expect(results[0]?.message).toContain('--patch');
        expect(readFileSync(filePath, 'utf-8')).toBe('custom instructions');
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('patches v8 wiring to the current version and adds auth instruction references', () => {
      const tempDir = mkdtempSync(path.join(tmpdir(), 'plumbus-init-'));
      const filePath = path.join(tempDir, '.github', 'copilot-instructions.md');

      try {
        mkdirSync(path.dirname(filePath), { recursive: true });
        const v8WithoutAuth = generateCopilotInstructions(false)
          .replace(
            new RegExp(`plumbus:agent-wiring version=${AGENT_WIRING_VERSION}`, 'g'),
            'plumbus:agent-wiring version=8',
          )
          .split('\n')
          .filter((line) => !line.includes('@plumbus/auth'))
          .join('\n');
        writeFileSync(filePath, v8WithoutAuth, 'utf-8');

        const results = writeAgentFiles(tempDir, ['copilot'], false, false, false, 'patch');
        const updated = readFileSync(filePath, 'utf-8');

        expect(results[0]?.action).toBe('patched');
        expect(updated).toContain(`plumbus:agent-wiring version=${AGENT_WIRING_VERSION}`);
        expect(updated).toContain('node_modules/@plumbus/auth/instructions/framework.md');
        expect(updated).toContain(
          'node_modules/@plumbus/auth-cognito/instructions/configure-cognito.md',
        );
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('patches v9 wiring to v10 and adds the loginContext admission pointer', () => {
      const tempDir = mkdtempSync(path.join(tmpdir(), 'plumbus-init-'));
      const filePath = path.join(tempDir, '.github', 'copilot-instructions.md');

      try {
        mkdirSync(path.dirname(filePath), { recursive: true });
        const v9 = generateCopilotInstructions(false)
          .replace(
            new RegExp(`plumbus:agent-wiring version=${AGENT_WIRING_VERSION}`, 'g'),
            'plumbus:agent-wiring version=9',
          )
          .replace(/, and invitation-only admission via loginContext[^|\n]*/g, '');
        writeFileSync(filePath, v9, 'utf-8');
        expect(v9).not.toContain('invitation-only admission via loginContext');

        const results = writeAgentFiles(tempDir, ['copilot'], false, false, false, 'patch');
        const updated = readFileSync(filePath, 'utf-8');

        expect(results[0]?.action).toBe('patched');
        expect(updated).toContain(`plumbus:agent-wiring version=${AGENT_WIRING_VERSION}`);
        expect(updated).toContain('invitation-only admission via loginContext');
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('patches managed wiring blocks and preserves surrounding user notes', () => {
      const tempDir = mkdtempSync(path.join(tmpdir(), 'plumbus-init-'));
      const filePath = path.join(tempDir, '.github', 'copilot-instructions.md');

      try {
        mkdirSync(path.dirname(filePath), { recursive: true });
        const original = [
          '<!-- user note -->',
          generateCopilotInstructions(false).replace(
            '## Non-Negotiable Guardrails',
            '## Old Guardrails',
          ),
          '<!-- user footer -->',
        ].join('\n');
        writeFileSync(filePath, original, 'utf-8');

        const results = writeAgentFiles(tempDir, ['copilot'], false, false, false, 'patch');
        const updated = readFileSync(filePath, 'utf-8');

        expect(results[0]?.action).toBe('patched');
        expect(updated).toContain('<!-- user note -->');
        expect(updated).toContain('<!-- user footer -->');
        expect(updated).toContain('## Non-Negotiable Guardrails');
        expect(updated).not.toContain('## Old Guardrails');
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('creates missing files in patch mode', () => {
      const tempDir = mkdtempSync(path.join(tmpdir(), 'plumbus-init-'));

      try {
        const results = writeAgentFiles(tempDir, ['copilot'], false, false, false, 'patch');
        expect(results[0]?.action).toBe('created');
        expect(results[0]?.path).toBe('.github/copilot-instructions.md');
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('skips unmanaged files in patch mode', () => {
      const tempDir = mkdtempSync(path.join(tmpdir(), 'plumbus-init-'));
      const filePath = path.join(tempDir, '.github', 'copilot-instructions.md');

      try {
        mkdirSync(path.dirname(filePath), { recursive: true });
        writeFileSync(filePath, 'custom instructions', 'utf-8');

        const results = writeAgentFiles(tempDir, ['copilot'], false, false, false, 'patch');
        expect(results[0]?.action).toBe('skipped');
        expect(results[0]?.message).toContain('--force');
        expect(readFileSync(filePath, 'utf-8')).toBe('custom instructions');
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('replaces existing files in force mode', () => {
      const tempDir = mkdtempSync(path.join(tmpdir(), 'plumbus-init-'));
      const filePath = path.join(tempDir, '.github', 'copilot-instructions.md');

      try {
        mkdirSync(path.dirname(filePath), { recursive: true });
        writeFileSync(filePath, 'custom instructions', 'utf-8');

        const results = writeAgentFiles(tempDir, ['copilot'], false, false, false, 'force');
        const updated = readFileSync(filePath, 'utf-8');

        expect(results[0]?.action).toBe('replaced');
        expect(updated).toContain(`plumbus:agent-wiring version=${AGENT_WIRING_VERSION}`);
        expect(updated).not.toBe('custom instructions');
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('preserves an existing project brief even in force mode', () => {
      const tempDir = mkdtempSync(path.join(tmpdir(), 'plumbus-init-'));
      const briefPath = path.join(tempDir, '.plumbus', 'briefs', 'project.md');

      try {
        mkdirSync(path.dirname(briefPath), { recursive: true });
        writeFileSync(briefPath, 'custom brief', 'utf-8');

        const results = writeAgentFiles(tempDir, ['copilot'], false, true, false, 'force');
        const briefResult = results.find((result) => result.path === '.plumbus/briefs/project.md');
        expect(briefResult?.action).toBe('skipped');
        expect(readFileSync(briefPath, 'utf-8')).toBe('custom brief');
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe('Monorepo mode', () => {
    it('generates copilot instructions with backend/ paths', () => {
      const content = generateCopilotInstructions(false, true);
      expect(content).toContain('backend/app/capabilities/');
      expect(content).toContain('backend/app/entities/');
      expect(content).toContain('backend/config/');
      expect(content).toContain('frontend/');
      expect(content).toContain('libs/shared/types/');
      expect(content).toContain('Non-Negotiable Guardrails');
    });

    it('generates cursor rule with backend/ glob', () => {
      const content = generateCursorRule(false, true);
      expect(content).toContain('globs: backend/app/**');
      expect(content).toContain('backend/app/capabilities/');
      expect(content).toContain('Non-Negotiable Guardrails');
    });

    it('generates AGENTS.md with monorepo structure', () => {
      const content = generateAgentsMd(false, true);
      expect(content).toContain('backend/app/capabilities/');
      expect(content).toContain('frontend/');
      expect(content).toContain('libs/shared/types/');
      expect(content).toContain('Non-Negotiable Guardrails');
    });

    it('generates a Claude import with monorepo metadata', () => {
      const content = generateClaudeMd(false, true);
      expect(content).toMatch(/^@AGENTS\.md$/m);
      expect(content).toContain('layout=monorepo');
    });

    it('passes monorepo flag through writeAgentFiles', () => {
      const tempDir = mkdtempSync(path.join(tmpdir(), 'plumbus-init-mono-'));
      try {
        const written = writeAgentFiles(
          tempDir,
          ['copilot', 'agents-md', 'claude'],
          false,
          false,
          true,
        );
        expect(written.map((result) => result.path)).toContain('.github/copilot-instructions.md');
        expect(written.map((result) => result.path)).toContain('AGENTS.md');
        expect(written.map((result) => result.path)).toContain('CLAUDE.md');
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
});

describe('security release agent wiring', () => {
  const recipe = 'node_modules/@plumbus/core/instructions/upgrading-security-release.md';

  it.each([
    false,
    true,
  ])('includes the packaged checklist and guardrails in inline=%s mode', (inline) => {
    for (const monorepo of [false, true]) {
      for (const generate of [
        generateCopilotInstructions,
        generateCursorRule,
        generateAgentsMd,
        readGeneratedClaudeInstructions,
      ]) {
        const content = generate(inline, monorepo);
        expect(content).toContain(`plumbus:agent-wiring version=${AGENT_WIRING_VERSION}`);
        expect(content).toContain(recipe);
        expect(content).toContain('Plumbus primitives');
        expect(content).toContain('`ctx.*`');
        expect(content).toContain('never restore placeholder signing keys');
      }
    }
    expect(generateCursorCapabilityRule()).toContain(recipe);
  });
});

describe('classification agent discovery', () => {
  const recipe = 'node_modules/@plumbus/core/instructions/ai-classification.md';

  it.each([false, true])('links the recipe and provider indexes in inline=%s mode', (inline) => {
    for (const monorepo of [false, true]) {
      for (const generate of [
        generateCopilotInstructions,
        generateCursorRule,
        generateAgentsMd,
        readGeneratedClaudeInstructions,
      ]) {
        const content = generate(inline, monorepo);
        expect(content).toContain(recipe);
        expect(content).toContain('ctx.ai.classify()');
        expect(content).toContain('ctx.ai.decide()');
        expect(content).toContain('provider and model selection');
        for (const pkg of [
          'ai-decision',
          'ai-decision-typesafe',
          'ai-decision-laya',
          'ai-decision-openai',
        ]) {
          expect(content).toContain(`node_modules/@plumbus/${pkg}/instructions/README.md`);
        }
        expect(content).toContain('Use `ctx.data`, `ctx.events`, `ctx.flows`, `ctx.ai`');
      }
    }
    expect(generateCursorCapabilityRule()).toContain(recipe);
    expect(generateCursorCapabilityRule()).toContain('TypeSafe/Jev, Laya, or OpenAI Decisions');
  });
});

it.each([
  {
    version: 15,
    remove: /upgrading-security-release\.md/,
    restored: ['core/instructions/upgrading-security-release.md'],
  },
  {
    version: 16,
    remove: /ai-classification|ai-decision/,
    restored: [
      'core/instructions/ai-classification.md',
      'ai-decision-typesafe/instructions/README.md',
    ],
  },
  {
    version: 18,
    remove: /ai-decision-openai/,
    restored: ['ai-decision-openai/instructions/README.md'],
  },
])('patches v$version AGENTS.md while preserving app text', ({ version, remove, restored }) => {
  const root = mkdtempSync(path.join(tmpdir(), 'plumbus-patch-wiring-'));
  try {
    const old = generateAgentsMd(false)
      .replace(`version=${AGENT_WIRING_VERSION}`, `version=${version}`)
      .split('\n')
      .filter((line) => !remove.test(line))
      .join('\n');
    const file = path.join(root, 'AGENTS.md');
    const footer = version === 18 ? '\n' : '\nApp-owned footer\n';
    writeFileSync(file, `App-owned preface\n${old}${footer}`);
    const results = writeAgentFiles(root, ['agents-md'], false, false, false, 'patch');
    const updated = readFileSync(file, 'utf8');
    expect(results[0]?.action).toBe('patched');
    expect(updated).toContain(`version=${AGENT_WIRING_VERSION}`);
    for (const recipe of restored) {
      const reference = `node_modules/@plumbus/${recipe}`;
      expect(old).not.toContain(reference);
      expect(updated).toContain(reference);
    }
    expect(updated.startsWith('App-owned preface\n')).toBe(true);
    expect(updated.endsWith(footer)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.each([
  generateAgentsMd,
  readGeneratedClaudeInstructions,
  generateCopilotInstructions,
  generateCursorRule,
])('ships deployment guidance and full inline recipes through %s', (generate) => {
  for (const monorepo of [false, true]) {
    const reference = generate(false, monorepo);
    expect(reference).toContain('node_modules/@plumbus/core/instructions/deployment.md');
    expect(reference).toContain('node_modules/@plumbus/core/instructions/stabilization.md');
    const inline = generate(true, monorepo);
    expect(inline).toContain('<!-- bundled instruction: events.md -->');
    expect(inline).toContain('## Delivery policy and worker topology');
    expect(inline).toContain('## Cancellation, retries, and replay');
    expect(inline).toContain('Plumbus primitives');
  }
});
