// ── Governance Rule Engine ──
// Evaluates rules against system metadata (entities, capabilities, flows, events, prompts, AI config)
// Each rule produces GovernanceSignals

import type { CapabilityContract } from '../types/capability.js';
import type { EntityDefinition } from '../types/entity.js';
import type { GovernanceSeverity } from '../types/enums.js';
import type { EventDefinition } from '../types/event.js';
import type { FlowDefinition } from '../types/flow.js';
import type { GovernanceOverride, GovernanceSignal } from '../types/governance.js';
import type { PromptDefinition } from '../types/prompt.js';

// ── Rule Category ──
export type RuleCategory = 'security' | 'privacy' | 'architecture' | 'ai';

// ── System Inventory — everything the engine evaluates ──
export interface SystemInventory {
  capabilities: CapabilityContract[];
  entities: EntityDefinition[];
  flows: FlowDefinition[];
  events: EventDefinition[];
  prompts: PromptDefinition[];
}

// ── Governance Rule ──
export interface GovernanceRule {
  id: string;
  category: RuleCategory;
  severity: GovernanceSeverity;
  description: string;
  evaluate: (inventory: SystemInventory) => GovernanceSignal[];
}

// ── Engine Result ──
export interface GovernanceResult {
  signals: GovernanceSignal[];
  overrideApplied: GovernanceOverride[];
  /** Signals that remain after overrides */
  effective: GovernanceSignal[];
  summary: {
    total: number;
    high: number;
    warning: number;
    info: number;
    overridden: number;
  };
}

// ── Rule Engine ──
export interface GovernanceRuleEngine {
  register(rule: GovernanceRule): void;
  registerMany(rules: GovernanceRule[]): void;
  unregister(ruleId: string): void;
  getRules(): GovernanceRule[];
  getRulesByCategory(category: RuleCategory): GovernanceRule[];
  evaluate(inventory: SystemInventory, overrides?: GovernanceOverride[]): GovernanceResult;
}

export function createGovernanceRuleEngine(): GovernanceRuleEngine {
  const rules = new Map<string, GovernanceRule>();

  return {
    register(rule) {
      rules.set(rule.id, rule);
    },

    registerMany(newRules) {
      for (const rule of newRules) {
        rules.set(rule.id, rule);
      }
    },

    unregister(ruleId) {
      rules.delete(ruleId);
    },

    getRules() {
      return [...rules.values()];
    },

    getRulesByCategory(category) {
      return [...rules.values()].filter((r) => r.category === category);
    },

    evaluate(inventory, overrides = []) {
      const allSignals: GovernanceSignal[] = [];
      for (const rule of rules.values()) {
        const signals = rule.evaluate(inventory);
        for (let i = 0; i < signals.length; i++) {
          const signal = signals[i];
          if (signal) allSignals.push(signal);
        }
      }

      // Index overrides by rule ID (first matching override wins, matching Array.prototype.find)
      const overrideByRule = new Map<string, GovernanceOverride>();
      for (let i = 0; i < overrides.length; i++) {
        const override = overrides[i];
        if (override && !overrideByRule.has(override.rule)) {
          overrideByRule.set(override.rule, override);
        }
      }

      const appliedSet = new Set<GovernanceOverride>();
      const overrideApplied: GovernanceOverride[] = [];
      const effective: GovernanceSignal[] = [];
      let high = 0;
      let warning = 0;
      let info = 0;

      for (let i = 0; i < allSignals.length; i++) {
        const signal = allSignals[i];
        if (!signal) continue;
        const override = overrideByRule.get(signal.rule);
        if (override !== undefined) {
          if (!appliedSet.has(override)) {
            appliedSet.add(override);
            overrideApplied.push(override);
          }
        } else {
          effective.push(signal);
          if (signal.severity === 'high') high++;
          else if (signal.severity === 'warning') warning++;
          else if (signal.severity === 'info') info++;
        }
      }

      return {
        signals: allSignals,
        overrideApplied,
        effective,
        summary: {
          total: allSignals.length,
          high,
          warning,
          info,
          overridden: allSignals.length - effective.length,
        },
      };
    },
  };
}
