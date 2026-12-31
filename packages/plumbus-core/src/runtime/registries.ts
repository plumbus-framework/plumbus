import type { DiscoveredResources } from '../cli/discover.js';
import { PromptRegistry } from '../ai/prompt-registry.js';
import { EntityRegistry } from '../data/registry.js';
import { EventRegistry } from '../events/registry.js';
import { CapabilityRegistry } from '../execution/capability-registry.js';
import { FlowRegistry } from '../flows/registry.js';

export function createRuntimeRegistries(resources: DiscoveredResources) {
  const capabilities = new CapabilityRegistry();
  capabilities.registerAll(resources.capabilities);
  const entities = new EntityRegistry();
  entities.registerAll(resources.entities);
  const events = new EventRegistry();
  events.registerAll(resources.events);
  const flows = new FlowRegistry();
  flows.registerAll(resources.flows);
  const promptRegistry = new PromptRegistry();
  for (const prompt of resources.prompts) {
    promptRegistry.register(prompt);
  }
  return { capabilities, entities, events, flows, promptRegistry };
}
