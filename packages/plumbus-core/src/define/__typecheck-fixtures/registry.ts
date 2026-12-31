import { expectTypeOf } from 'vitest';
import type {
  DataService,
  EventService,
  FlowService,
  Repository,
} from '../../../dist/types/context.js';
import type { CapabilityStep, FlowTrigger, WaitStep } from '../../../dist/types/flow.js';
import type {
  RegisteredCapabilityName,
  RegisteredEntities,
  RegisteredEventName,
  RegisteredFlowName,
} from '../../../dist/types/registry.js';

// Registry defaults before an application augments PlumbusRegistry.
expectTypeOf<RegisteredCapabilityName>().toEqualTypeOf<string>();
expectTypeOf<RegisteredEventName>().toEqualTypeOf<string>();
expectTypeOf<RegisteredFlowName>().toEqualTypeOf<string>();
expectTypeOf<RegisteredEntities>().toEqualTypeOf<Record<string, Repository>>();
expectTypeOf<Record<string, Repository>>().toExtend<DataService>();
expectTypeOf<CapabilityStep['capability']>().toEqualTypeOf<string | undefined>();
expectTypeOf<FlowTrigger['event']>().toEqualTypeOf<string>();
expectTypeOf<WaitStep['event']>().toEqualTypeOf<string>();
expectTypeOf<EventService['emit']>().parameter(0).toEqualTypeOf<string>();
expectTypeOf<FlowService['start']>().parameter(0).toEqualTypeOf<string>();
